import {
  BarcodeDetector,
  BarcodeFormat,
  prepareZXingModule,
} from 'barcode-detector/ponyfill';

/**
 * Formats the scanner looks for. Fewer formats = faster detection.
 */
export const SCAN_FORMATS: BarcodeFormat[] = [
  'qr_code',
  'data_matrix',
  'code_128',
  'code_39',
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'itf',
];

let prepared = false;

/**
 * Serve the ZXing .wasm from our own assets (copied there by angular.json)
 * instead of the default jsDelivr CDN, so scanning works offline / in Capacitor.
 * Starts the wasm download right away (fireImmediately).
 */
export function prepareBarcodeDetector(): void {
  if (prepared) {
    return;
  }
  prepared = true;
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith('.wasm')
          ? new URL(`assets/zxing/${path}`, document.baseURI).href
          : prefix + path,
    },
    fireImmediately: true,
  }).catch((err) => {
    // Allow a retry on the next scan (e.g. after a network hiccup).
    prepared = false;
    console.error('ZXing wasm failed to load', err);
  });
}

export function createBarcodeDetector(): BarcodeDetector {
  prepareBarcodeDetector();
  return new BarcodeDetector({ formats: SCAN_FORMATS });
}
