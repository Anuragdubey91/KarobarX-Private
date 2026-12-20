import {
  AndroidImportance,
  getPermissionsAsync,
  requestPermissionsAsync,
  SchedulableTriggerInputTypes,
  scheduleNotificationAsync,
  setNotificationChannelAsync,
  setNotificationHandler,
} from 'expo-notifications';
import { Platform } from 'react-native';

setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

export async function setupNotificationsAsync(): Promise<boolean> {
  if (Platform.OS === 'web') {
    return false;
  }
  if (Platform.OS === 'android') {
    await setNotificationChannelAsync('karobarx-alerts', {
      name: 'Business Alerts',
      importance: AndroidImportance.DEFAULT,
    });
  }

  const { status: existingStatus } = await getPermissionsAsync();
  let finalStatus = existingStatus;
  if (existingStatus !== 'granted') {
    const { status } = await requestPermissionsAsync();
    finalStatus = status;
  }
  return finalStatus === 'granted';
}

export async function scheduleLocalAlert(params: {
  title: string;
  body: string;
  delaySeconds?: number;
}): Promise<string> {
  return scheduleNotificationAsync({
    content: {
      title: params.title,
      body: params.body,
    },
    trigger:
      params.delaySeconds && params.delaySeconds > 0
        ? {
            type: SchedulableTriggerInputTypes.TIME_INTERVAL,
            seconds: params.delaySeconds,
          }
        : null,
  });
}
