import { create } from 'zustand';

interface ScannerState {
  lastScannedBarcode: string | null;
  setLastScannedBarcode: (code: string | null) => void;
}

export const useScannerStore = create<ScannerState>((set) => ({
  lastScannedBarcode: null,
  setLastScannedBarcode: (lastScannedBarcode) => set({ lastScannedBarcode }),
}));
