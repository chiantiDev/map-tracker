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
      eventsPerSecond: 5,
    },
  },
});

interface LocationPayload {
  userId: string;
  lng: number;
  lat: number;
}

const getOrCreateUserId = (): string => {
  let id = sessionStorage.getItem('tracker_user_id');
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem('tracker_user_id', id);
  }
  return id;
};

export function LiveTrackingMap() {
  const mapContainer = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maptilersdk.Map | null>(null);
  const markersRef = useRef<Record<string, maptilersdk.Marker>>({});
  const myMarkerRef = useRef<maptilersdk.Marker | null>(null);
  const hasCenteredRef = useRef<boolean>(false);
  const myUserIdRef = useRef<string>(getOrCreateUserId());
  const lastSentRef = useRef<number>(0);

  const [onlineCount, setOnlineCount] = useState<number>(1);
  const [gpsStatus, setGpsStatus] = useState<string>('Определение GPS...');
  const [channelStatus, setChannelStatus] = useState<string>('Подключение...');

  useEffect(() => {
    if (mapRef.current || !mapContainer.current) return;

    maptilersdk.config.apiKey = MAPTILER_API_KEY;

    const map = new maptilersdk.Map({
      container: mapContainer.current,
      style: 'streets-v2',
      center: [27.5615, 53.9045],
      zoom: 12,
    });
    mapRef.current = map;

    const channel = supabase.channel('live-devices-room', {
      config: {
        presence: { key: myUserIdRef.current },
        broadcast: { self: false }, // Не получать свои же broadcast-сообщения
      },
    });

    // 1. Presence используем ТОЛЬКО для подсчёта людей и удаления ушедших
    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState();
      const activeIds = new Set(Object.keys(state));
      setOnlineCount(activeIds.size);

      // Удаляем маркеры тех, кто вышел из комнаты
      Object.keys(markersRef.current).forEach((existingId) => {
        if (!activeIds.has(existingId)) {
          markersRef.current[existingId].remove();
          delete markersRef.current[existingId];
        }
      });
    });

    // 2. Координаты других устройств принимаем через лёгкий канал broadcast
    channel.on('broadcast', { event: 'location' }, ({ payload }: { payload: LocationPayload }) => {
      const { userId, lng, lat } = payload;
      if (!userId || userId === myUserIdRef.current) return;

      if (markersRef.current[userId]) {
        markersRef.current[userId].setLngLat([lng, lat]);
      } else {
        const marker = new maptilersdk.Marker({
          innerColor: '#e63946',
          offset: [0, -10],
        }).setLngLat([lng, lat]);

        map.addMarker(marker);
        markersRef.current[userId] = marker;
      }
    });

    let watchId: number | undefined;
    let lastCoords: { lng: number; lat: number } | null = null;

    // Вспомогательная функция для отправки текущих координат в сеть
    const broadcastMyLocation = () => {
      if (lastCoords && channel.state === 'joined') {
        void channel.send({
          type: 'broadcast',
          event: 'location',
          payload: { userId: myUserIdRef.current, ...lastCoords },
        });
      }
    };

    // Когда кто-то новый заходит в комнату — сразу делимся с ним своими координатами
    channel.on('presence', { event: 'join' }, () => {
      broadcastMyLocation();
    });

    // Периодически (раз в 5 сек) отправляем свои координаты, даже если устройство лежит неподвижно
    const heartbeatInterval = setInterval(() => {
      broadcastMyLocation();
    }, 5000);

    channel.subscribe(async (status) => {
      setChannelStatus(status);

      if (status === 'SUBSCRIBED') {
        // Регистрируемся в комнате один раз
        await channel.track({ online: true });

        // Если координаты уже были получены до переподключения — сразу шлём их
        if (lastCoords) {
          void channel.send({
            type: 'broadcast',
            event: 'location',
            payload: { userId: myUserIdRef.current, ...lastCoords },
          });
        }
      }
    });

    // 3. Единственный слушатель GPS на всю страницу (без конфликта с GeolocateControl)
    const handleSuccess = (pos: GeolocationPosition) => {
      const { longitude: lng, latitude: lat, accuracy } = pos.coords;
      lastCoords = { lng, lat };
      setGpsStatus(`GPS ОК (±${Math.round(accuracy)}м)`);

      // Рисуем/двигаем свой синий маркер локально
      if (myMarkerRef.current) {
        myMarkerRef.current.setLngLat([lng, lat]);
      } else {
        myMarkerRef.current = new maptilersdk.Marker({
          innerColor: '#007cbf',
        }).setLngLat([lng, lat]);
        map.addMarker(myMarkerRef.current);
      }

      // При первом получении координат центрируем карту на себе
      if (!hasCenteredRef.current) {
        map.flyTo({ center: [lng, lat], zoom: 15 });
        hasCenteredRef.current = true;
      }

      // Отправляем координаты в сеть не чаще 1 раза в 2 секунды
      const now = Date.now();
      if (now - lastSentRef.current < 2000) return;
      lastSentRef.current = now;

      if (channel.state === 'joined') {
        void channel.send({
          type: 'broadcast',
          event: 'location',
          payload: { userId: myUserIdRef.current, lng, lat },
        });
      }
    };

    const handleError = (err: GeolocationPositionError) => {
      setGpsStatus(`Ошибка GPS (${err.code}): ${err.message}`);
    };

    navigator.geolocation.getCurrentPosition(handleSuccess, handleError, {
      enableHighAccuracy: false,
      timeout: 15000,
      maximumAge: 10000,
    });

    watchId = navigator.geolocation.watchPosition(handleSuccess, handleError, {
      enableHighAccuracy: true,
      timeout: 15000,
      maximumAge: 5000,
    });

    return () => {
      clearInterval(heartbeatInterval);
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
