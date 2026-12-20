import {useEffect, useRef, useState} from 'react';
import * as maptilersdk from '@maptiler/sdk';
import '@maptiler/sdk/dist/maptiler-sdk.css';
import { createClient } from '@supabase/supabase-js';
import './LiveTrackingMap.css'

// Подставьте ваши данные из настроек Supabase
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

interface UserPresence {
  userId: string;
  lng: number;
  lat: number;
}

export function LiveTrackingMap() {
  const [onlineCount, setOnlineCount] = useState<number>(1);

  const mapContainer = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maptilersdk.Map | null>(null);
  const markersRef = useRef<Record<string, maptilersdk.Marker>>({});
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

    maptilersdk.config.apiKey = import.meta.env.VITE_MAPTILER_API_KEY;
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
    let watchId: number;

    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        watchId = navigator.geolocation.watchPosition(
          async (pos) => {
            // Отправляем свои координаты в общий канал
            await channel.track({
              userId: myUserIdRef.current,
              lng: pos.coords.longitude,
              lat: pos.coords.latitude,
            });
          },
          (err) => console.error('Ошибка GPS:', err),
          { enableHighAccuracy: true, maximumAge: 3000 }
        );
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
    <div className="map-wrap">
      <div ref={mapContainer} className="map" />;
      <div style={{ position: 'relative', width: '100%', height: '500px' }}>
        <div style={{
          position: 'absolute', top: 10, left: 10, zIndex: 10,
          background: 'white', padding: '6px 12px', borderRadius: 8,
          boxShadow: '0 2px 6px rgba(0,0,0,0.2)', fontSize: 14
        }}>
          Устройств в сети: {onlineCount}
        </div>
      </div>
    </div>
  )
}
