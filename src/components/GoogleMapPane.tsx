import React, { useEffect, useRef } from 'react';
import { APIProvider, Map, useMap } from '@vis.gl/react-google-maps';
import { allPlaces, placesOfDay, findPlace, sanitiseMapCoord } from '../lib/itineraryOps';
import { MARKER_COLORS, type MapPaneProps } from './MapPane';

/**
 * Google base map for trips whose `mapProvider` is "google" (plan item 41).
 * Google's terms require Places results to be shown on a Google map, so a
 * Google trip always gets this pane, and a free / amap trip never does.
 * Mirrors LeafletMapPane: numbered markers for the shown day, a dashed
 * route line, fit-to-bounds / zoom-to-selection. The Google logo and terms
 * links are drawn by the map itself and must stay visible (nothing is
 * overlaid on the map's bottom edge).
 *
 * The browser key comes from GET /api/config (public by design, restricted
 * by HTTP referrer in Google Cloud).
 */
export default function GoogleMapPane(props: MapPaneProps & { apiKey: string }) {
  return (
    <APIProvider apiKey={props.apiKey}>
      <Map
        defaultCenter={{ lat: 20, lng: 0 }}
        defaultZoom={2}
        gestureHandling="cooperative"
        disableDefaultUI={false}
        mapTypeControl={false}
        streetViewControl={false}
        style={{ width: '100%', height: '100%' }}
      >
        <Overlays {...props} />
      </Map>
    </APIProvider>
  );
}

function Overlays({ itinerary, activeDay, selectedPlaceId, onSelectPlace, changedPlaceIds }: MapPaneProps) {
  const map = useMap();
  const markers = useRef<google.maps.Marker[]>([]);
  const line = useRef<google.maps.Polyline | null>(null);

  useEffect(() => {
    if (!map) return;
    markers.current.forEach(m => m.setMap(null));
    markers.current = [];
    line.current?.setMap(null);
    line.current = null;
    if (!itinerary) return;

    const day = activeDay == null ? undefined : itinerary.days.find(d => d.dayNumber === activeDay);
    const places = day ? placesOfDay(day) : allPlaces(itinerary);
    const bounds = new google.maps.LatLngBounds();
    places.forEach((place, idx) => {
      const c = sanitiseMapCoord(place.coordinates);
      if (!c) return;
      const selected = selectedPlaceId === place.id;
      const color = selected ? MARKER_COLORS.selected : changedPlaceIds?.includes(place.id) ? MARKER_COLORS.changed : MARKER_COLORS.stop;
      const marker = new google.maps.Marker({
        map,
        position: c,
        title: place.name,
        zIndex: selected ? 1000 : idx,
        label: { text: String(idx + 1), color: '#FFFFFF', fontSize: '13px', fontWeight: '600' },
        icon: { path: google.maps.SymbolPath.CIRCLE, scale: selected ? 17 : 14, fillColor: color, fillOpacity: 1, strokeColor: '#FFFFFF', strokeWeight: 2 },
      });
      marker.addListener('click', () => onSelectPlace(place.id));
      markers.current.push(marker);
      bounds.extend(c);
    });

    if (day) {
      const path = places.map(p => sanitiseMapCoord(p.coordinates)).filter((c): c is { lat: number; lng: number } => !!c);
      if (path.length >= 2) {
        line.current = new google.maps.Polyline({
          map,
          path,
          strokeOpacity: 0,
          icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.9, strokeColor: MARKER_COLORS.route, scale: 3 }, offset: '0', repeat: '12px' }],
        });
      }
    }

    const focus = selectedPlaceId ? findPlace(itinerary, selectedPlaceId)?.place : undefined;
    const focusCoord = focus ? sanitiseMapCoord(focus.coordinates) : null;
    if (focusCoord) {
      map.setCenter(focusCoord);
      map.setZoom(15);
    } else if (markers.current.length > 0) {
      map.fitBounds(bounds, 40);
    }
  }, [map, itinerary, activeDay, selectedPlaceId, onSelectPlace, changedPlaceIds]);

  useEffect(
    () => () => {
      markers.current.forEach(m => m.setMap(null));
      line.current?.setMap(null);
    },
    [],
  );

  return null;
}
