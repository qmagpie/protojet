import {
  inject,
  Component,
  NgZone,
  AfterViewInit,
  OnDestroy,
  ElementRef,
  ViewChild,
} from '@angular/core';
import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTitle,
  IonToolbar,
  ModalController,
} from '@ionic/angular/standalone';

import { addIcons } from 'ionicons';
import { close, image } from 'ionicons/icons';
import type { BarcodeDetector, DetectedBarcode } from 'barcode-detector/ponyfill';

import { createBarcodeDetector } from './barcode-detector';

/** Same throttling as the old html5-qrcode config ({ fps: 10 }). */
const SCAN_INTERVAL_MS = 100;

@Component({
  selector: 'app-scan-modal',
  templateUrl: './scan-modal.component.html',
  styleUrls: ['./scan-modal.component.scss'],
  standalone: true,
  imports: [
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonIcon,
    IonSelect,
    IonSelectOption,
    IonSpinner,
    IonTitle,
    IonToolbar,
  ],
})
export class ScanModalComponent implements AfterViewInit, OnDestroy {
  /** Set via componentProps: true = camera picker + scan from image file. */
  withUI: boolean = false;

  @ViewChild('video', { static: true })
  videoRef!: ElementRef<HTMLVideoElement>;

  @ViewChild('scanBox', { static: true })
  scanBoxRef!: ElementRef<HTMLDivElement>;

  cameras: MediaDeviceInfo[] = [];
  selectedCameraId: string | null = null;
  errorMessage: string | null = null;
  /** True once the camera stream is actually playing; until then the video area is hidden. */
  videoReady = false;

  private detector: BarcodeDetector = createBarcodeDetector();
  private stream: MediaStream | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private finished = false;
  /** Offscreen canvas holding the part of the frame under the scan box. */
  private cropCanvas = document.createElement('canvas');
  private cropCtx = this.cropCanvas.getContext('2d', {
    willReadFrequently: true,
  })!;

  private ngZone = inject(NgZone);
  private modalCtrl = inject(ModalController);

  constructor() {
    addIcons({ close, image });
  }

  ngAfterViewInit(): void {
    this.startCamera();
  }

  ngOnDestroy(): void {
    this.stopCamera();
  }

  async startCamera(deviceId?: string) {
    this.stopCamera();
    this.errorMessage = null;

    try {
      const video: MediaTrackConstraints = deviceId
        ? { deviceId: { exact: deviceId } }
        : { facingMode: 'environment' };
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { ...video, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (err) {
      console.error('Camera error', err);
      this.errorMessage = 'Kameru se nepodařilo spustit.';
      return;
    }

    if (this.finished) {
      // Modal was closed while waiting for camera permission.
      this.stopCamera();
      return;
    }

    const videoEl = this.videoRef.nativeElement;
    videoEl.srcObject = this.stream;
    await videoEl.play().catch(() => undefined);
    this.videoReady = true;

    this.selectedCameraId =
      this.stream.getVideoTracks()[0]?.getSettings().deviceId ?? null;
    if (this.withUI && this.cameras.length === 0) {
      // Device labels are only available after permission was granted.
      const devices = await navigator.mediaDevices.enumerateDevices();
      this.cameras = devices.filter((d) => d.kind === 'videoinput');
    }

    this.active = true;
    this.ngZone.runOutsideAngular(() => this.scheduleDetect());
  }

  stopCamera() {
    this.active = false;
    this.videoReady = false;
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.videoRef) {
      this.videoRef.nativeElement.srcObject = null;
    }
  }

  onCameraChange(deviceId: string) {
    if (deviceId && deviceId !== this.selectedCameraId) {
      this.startCamera(deviceId);
    }
  }

  async onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) {
      return;
    }
    try {
      const barcodes = await this.detector.detect(file);
      if (barcodes.length > 0) {
        this.onScanSuccess(barcodes[0]);
      } else {
        this.errorMessage = 'V obrázku nebyl nalezen žádný kód.';
      }
    } catch (err) {
      console.error('Scan from file failed', err);
      this.errorMessage = 'Obrázek se nepodařilo zpracovat.';
    }
  }

  close() {
    this.finished = true;
    this.stopCamera();
    this.modalCtrl.dismiss(null, 'cancel');
  }

  /** Detection loop: one detect() at a time, at most every SCAN_INTERVAL_MS. */
  private scheduleDetect() {
    if (!this.active) {
      return;
    }
    this.timerId = setTimeout(() => this.detectFrame(), SCAN_INTERVAL_MS);
  }

  private async detectFrame() {
    const video = this.videoRef.nativeElement;
    if (!this.active) {
      return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      this.scheduleDetect();
      return;
    }
    try {
      const crop = this.cropToScanBox(video);
      if (!crop) {
        this.scheduleDetect();
        return;
      }
      const barcodes = await this.detector.detect(crop);
      if (this.active && barcodes.length > 0) {
        this.ngZone.run(() => this.onScanSuccess(barcodes[0]));
        return;
      }
    } catch (err) {
      // Errors are ignored and scanning continues (as before with html5-qrcode).
      console.warn('detect() failed', err);
    }
    this.scheduleDetect();
  }

  /**
   * Copies the part of the current video frame that is visible under the
   * scan box into cropCanvas, so only codes inside the box get detected.
   * Accounts for `object-fit: cover` (video scaled + centered + clipped).
   */
  private cropToScanBox(video: HTMLVideoElement): HTMLCanvasElement | null {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) {
      return null;
    }
    const videoRect = video.getBoundingClientRect();
    const boxRect = this.scanBoxRef.nativeElement.getBoundingClientRect();
    if (!videoRect.width || !boxRect.width) {
      return null;
    }

    // object-fit: cover → uniform scale, centered.
    const scale = Math.max(videoRect.width / vw, videoRect.height / vh);
    const offsetX = (videoRect.width - vw * scale) / 2;
    const offsetY = (videoRect.height - vh * scale) / 2;

    // Box position in video pixel coordinates, clamped to the frame.
    const sx = Math.max(0, (boxRect.left - videoRect.left - offsetX) / scale);
    const sy = Math.max(0, (boxRect.top - videoRect.top - offsetY) / scale);
    const sw = Math.min(vw - sx, boxRect.width / scale);
    const sh = Math.min(vh - sy, boxRect.height / scale);
    if (sw <= 0 || sh <= 0) {
      return null;
    }

    const w = Math.round(sw);
    const h = Math.round(sh);
    if (this.cropCanvas.width !== w || this.cropCanvas.height !== h) {
      this.cropCanvas.width = w;
      this.cropCanvas.height = h;
    }
    this.cropCtx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
    return this.cropCanvas;
  }

  private onScanSuccess(barcode: DetectedBarcode) {
    if (this.finished) {
      return;
    }
    this.finished = true;
    console.log(`Scan result: ${barcode.rawValue}`, barcode);
    this.beepScannerSound();
    this.stopCamera();

    const { x, y, width, height } = barcode.boundingBox;
    this.modalCtrl.dismiss(
      {
        scannedText: barcode.rawValue,
        scannedResult: {
          rawValue: barcode.rawValue,
          format: barcode.format,
          boundingBox: { x, y, width, height },
          cornerPoints: barcode.cornerPoints,
        },
      },
      'scan'
    );
  }

  beepScannerSound() {
    const audioCtx = new AudioContext();

    const oscillator = audioCtx.createOscillator();
    const gainNode = audioCtx.createGain();

    oscillator.type = 'square';
    oscillator.frequency.setValueAtTime(1000, audioCtx.currentTime);

    gainNode.gain.setValueAtTime(0, audioCtx.currentTime);
    gainNode.gain.linearRampToValueAtTime(0.5, audioCtx.currentTime + 0.01); // fade in
    gainNode.gain.linearRampToValueAtTime(0, audioCtx.currentTime + 0.1); // fade out

    oscillator.connect(gainNode);
    gainNode.connect(audioCtx.destination);

    oscillator.start();
    oscillator.stop(audioCtx.currentTime + 0.15); // short beep
  }
}
