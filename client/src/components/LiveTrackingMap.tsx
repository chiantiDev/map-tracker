import {useEffect, useRef, useState} from 'react';
import * as maptilersdk from '@maptiler/sdk';
import '@maptiler/sdk/dist/maptiler-sdk.css';
import { createClient } from '@supabase/supabase-js';
import './LiveTrackingMap.css'

const MAPTILER_API_KEY = import.meta.env.VITE_MAPTILER_API_KEY;
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  realtime: {
    params: {
      eventsPerSecond: 10,
    },
  },
});

interface UserPresence {
  userId: string;
  lng: number;
  lat: number;
}

export function LiveTrackingMap() {
  const [onlineCount, setOnlineCount] = useState<number>(1);

  // состояние для вывода статуса/ошибки GPS прямо на экран:
  const [gpsStatus, setGpsStatus] = useState<string>('Определение GPS...');

  const [channelStatus, setChannelStatus] = useState<string>('Подключение...');

  const mapContainer = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maptilersdk.Map | null>(null);
  const markersRef = useRef<Record<string, maptilersdk.Marker>>({});
  const lastSentRef = useRef<number>(0);
  // Генерируем уникальный ID для текущей вкладки/устройства
  const getOrCreateUserId = () => {
    let id = sessionStorage.getItem('tracker_user_id');
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem('tracker_user_id', id);
    }
    return id;
  };

  const myUserIdRef = useRef<string>(getOrCreateUserId());


  useEffect(() => {
    if (mapRef.current || !mapContainer.current) return;

    maptilersdk.config.apiKey = MAPTILER_API_KEY;
    const map = new maptilersdk.Map({
      container: mapContainer.current,
      style: maptilersdk.MapStyle.STREETS,
      geolocate: maptilersdk.GeolocationType.POINT,
      zoom: 12,
    });
    mapRef.current = map;

    // 1. Создаём общую комнату (канал) для отслеживания
    const channel = supabase.channel('live-devices-room', {
      config: {
        presence: {
          key: myUserIdRef.current,
        },
      },
    });

    // 2. Слушаем синхронизацию всех активных устройств в комнате
    channel.on('presence', { event: 'sync' }, () => {
      if (!mapRef.current) return;

      const state = channel.presenceState<UserPresence>();
      setOnlineCount(Object.keys(state).length);
      const activeUserIds = new Set<string>();

      // Проходим по всем активным пользователям
      Object.entries(state).forEach(([userId, presences]) => {
        // Не рисуем красный маркер для самого себя
        if (userId === myUserIdRef.current) return;

        // Берем самые свежие координаты этого устройства
        const latest = presences[presences.length - 1];
        if (!latest || typeof latest.lng !== 'number' || typeof latest.lat !== 'number') return;

        activeUserIds.add(userId);

        if (markersRef.current[userId]) {
          // Двигаем существующий маркер
          markersRef.current[userId].setLngLat([latest.lng, latest.lat]);
        } else {
          // Создаём новый маркер по актуальному API MapTiler SDK v5+
          markersRef.current[userId] = new maptilersdk.Marker({
            innerColor: '#e63946',
          }).setLngLat([latest.lng, latest.lat]);

          map.addMarker(markersRef.current[userId]);
        }

      });

      // Удаляем маркеры тех, кто закрыл страницу или отключился
      Object.keys(markersRef.current).forEach((existingId) => {
        if (!activeUserIds.has(existingId)) {
          markersRef.current[existingId].remove();
          delete markersRef.current[existingId];
        }
      });
    });

    // 3. Подключаемся к каналу и начинаем отправлять свои GPS-координаты
    let watchId: number | undefined;

    channel.subscribe(async (status) => {
      setChannelStatus(status);
      if (status === 'SUBSCRIBED') {
        // 1. Сразу регистрируем устройство в комнате, чтобы счётчик обновился мгновенно
        const res = await channel.track({
          userId: myUserIdRef.current,
          lng: null,
          lat: null,
        });
        setChannelStatus(`${status} (track: ${res})`);

        const handleSuccess = async (pos: GeolocationPosition) => {
          setGpsStatus(`GPS ОК (±${Math.round(pos.coords.accuracy)}м)`);
          const now = Date.now();
          // Отправляем координаты в Supabase не чаще одного раза в 2000 мс (2 секунды)
          if (now - lastSentRef.current < 2000) return;
          lastSentRef.current = now;

          // Проверяем, что канал открыт перед отправкой
          if (channel.state === 'joined') {
            await channel.track({
              userId: myUserIdRef.current,
              lng: pos.coords.longitude,
              lat: pos.coords.latitude,
            });
          }
        };

        const handleError = (err: GeolocationPositionError) => {
          setGpsStatus(`Ошибка GPS (${err.code}): ${err.message}`);
        };

        // 2. Мгновенный первичный запрос координат (даже если устройство не двигается)
        navigator.geolocation.getCurrentPosition(handleSuccess, handleError, {
          enableHighAccuracy: false,
          timeout: 15000,
          maximumAge: 10000,
        });

        // 3. Непрерывное слежение при перемещении
        watchId = navigator.geolocation.watchPosition(handleSuccess, handleError, {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 5000,
        });
      }
    });

    const geolocateControl = new maptilersdk.GeolocateControl({
      positionOptions: { enableHighAccuracy: false },
      trackUserLocation: true,
    });

    map.addControl(geolocateControl, 'top-right');

// Запускаем геолокацию автоматически, как только карта загрузится
    map.on('load', () => {
      geolocateControl.trigger();
    });

    return () => {
      if (watchId !== undefined) {
        navigator.geolocation.clearWatch(watchId);
      }
      void supabase.removeChannel(channel);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  return (
    <div className={'map-wrap'}>
      <div ref={mapContainer} className={'map'}/>;
      <div className={'info-user-wrapper'}>
        <div className={'user-count'}>Устройств в сети: {onlineCount}</div>
        <div className={'gps-user-status'}>{gpsStatus}</div>
        {channelStatus}
      </div>
    </div>
  )
}
