import { CameraView, useCameraPermissions } from 'expo-camera';
import { router, useLocalSearchParams } from 'expo-router';
import { Flashlight, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Screen } from '@/components/ui/Screen';
import { getProductByBarcode } from '@/database/repositories/productRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAuthStore } from '@/stores/authStore';
import { usePosStore } from '@/stores/posStore';
import { useScannerStore } from '@/stores/scannerStore';
import { useToastStore } from '@/stores/toastStore';

export default function BarcodeScannerScreen() {
  const { colors } = useAppTheme();
  const { mode = 'lookup' } = useLocalSearchParams<{ mode?: 'pos' | 'lookup' | 'fill' }>();
  const [permission, requestPermission] = useCameraPermissions();
  const [torch, setTorch] = useState(false);
  const [scanned, setScanned] = useState(false);

  const businessId = useAuthStore((s) => s.business?.id);
  const addProduct = usePosStore((s) => s.addProduct);
  const setLastScannedBarcode = useScannerStore((s) => s.setLastScannedBarcode);
  const showToast = useToastStore((s) => s.show);

  const handleBarcodeScanned = async ({ data }: { data: string }) => {
    if (scanned || !data) return;
    setScanned(true);
    const code = data.trim();

    if (mode === 'fill') {
      setLastScannedBarcode(code);
      showToast('success', `Scanned barcode: ${code}`);
      router.back();
      return;
    }

    if (!businessId) {
      router.back();
      return;
    }

    const product = await getProductByBarcode(businessId, code);
    if (!product) {
      showToast('warning', `No product found for barcode ${code}`);
      setTimeout(() => setScanned(false), 1400);
      return;
    }

    if (mode === 'pos') {
      addProduct(product);
      showToast('success', `Added ${product.name} to cart`);
      router.back();
      return;
    }

    router.replace(`/products/${product.id}`);
  };

  if (!permission) {
    return (
      <Screen title="Barcode Scanner" showBack>
        <View style={styles.center}>
          <Text style={{ color: colors.textSecondary }}>Checking camera permissions...</Text>
        </View>
      </Screen>
    );
  }

  if (!permission.granted) {
    return (
      <Screen title="Camera Access Needed" showBack>
        <View style={styles.center}>
          <Text style={[styles.permText, { color: colors.textPrimary }]}>
            Allow camera access to scan product barcodes and QR codes.
          </Text>
          <Button title="Grant Camera Permission" onPress={requestPermission} />
        </View>
      </Screen>
    );
  }

  return (
    <View style={styles.container}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        enableTorch={torch}
        barcodeScannerSettings={{
          barcodeTypes: ['ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'code39', 'qr'],
        }}
        onBarcodeScanned={scanned ? undefined : handleBarcodeScanned}
      />

      <View style={styles.overlayTop}>
        <Pressable onPress={() => router.back()} style={styles.circleBtn}>
          <X size={20} color="#FFFFFF" />
        </Pressable>
        <Text style={styles.headerText}>Align barcode inside frame</Text>
        <Pressable onPress={() => setTorch((v) => !v)} style={styles.circleBtn}>
          <Flashlight size={20} color={torch ? '#FACC15' : '#FFFFFF'} />
        </Pressable>
      </View>

      <View style={styles.reticleWrap}>
        <View style={styles.reticle} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 16,
  },
  permText: {
    fontSize: 15,
    textAlign: 'center',
    lineHeight: 22,
  },
  overlayTop: {
    marginTop: 52,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  circleBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: 'rgba(15, 23, 42, 0.7)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
    backgroundColor: 'rgba(15, 23, 42, 0.6)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  reticleWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reticle: {
    width: 260,
    height: 150,
    borderWidth: 2,
    borderColor: '#3B82F6',
    borderRadius: 14,
    backgroundColor: 'transparent',
  },
});
