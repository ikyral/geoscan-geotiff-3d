import { useEffect, useRef } from "react";
import {
  ImageryLayer,
  NeverTileDiscardPolicy,
  OpenStreetMapImageryProvider,
  Rectangle,
  TextureMagnificationFilter,
  UrlTemplateImageryProvider,
  Viewer,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";

import type { LayerDetail } from "../types/api";
import { buildTileUrlTemplate } from "../utils/tileUrl";

export interface GlobeLayerState {
  layer: LayerDetail;
  visible: boolean;
  opacity: number;
}

interface GlobeViewerProps {
  layers: GlobeLayerState[];
  flyToLayer: LayerDetail | null;
  apiBaseUrl?: string;
}

export function GlobeViewer({ layers, flyToLayer, apiBaseUrl = "" }: GlobeViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<Viewer | null>(null);
  const imageryMapRef = useRef<Map<string, { layer: ImageryLayer; url: string }>>(new Map());

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const viewer = new Viewer(container, {
      baseLayer: new ImageryLayer(
        new OpenStreetMapImageryProvider({
          url: "https://tile.openstreetmap.org/",
          maximumLevel: 19,
        }),
      ),
      baseLayerPicker: false,
      geocoder: false,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      homeButton: false,
      infoBox: false,
      navigationHelpButton: false,
      sceneModePicker: false,
      selectionIndicator: false,
      scene3DOnly: true,
    });

    viewerRef.current = viewer;
    const registry = imageryMapRef.current;

    return () => {
      registry.clear();
      if (!viewer.isDestroyed()) {
        viewer.destroy();
      }
      viewerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;

    const existing = imageryMapRef.current;
    const activeIds = new Set(layers.map((item) => item.layer.id));

    for (const [id, entry] of existing.entries()) {
      if (!activeIds.has(id)) {
        viewer.imageryLayers.remove(entry.layer, true);
        existing.delete(id);
      }
    }

    for (const { layer, visible, opacity } of layers) {
      if (layer.status !== "ready" || !layer.bounds_wgs84) continue;
      const tileUrl = buildTileUrlTemplate(layer.id, layer.default_render_params, apiBaseUrl);
      const current = existing.get(layer.id);

      if (!current || current.url !== tileUrl) {
        if (current) {
          viewer.imageryLayers.remove(current.layer, true);
        }
        const [west, south, east, north] = layer.bounds_wgs84;
        const provider = new UrlTemplateImageryProvider({
          url: tileUrl,
          rectangle: Rectangle.fromDegrees(west, south, east, north),
          minimumLevel: layer.min_zoom,
          maximumLevel: layer.max_zoom,
          tileDiscardPolicy: new NeverTileDiscardPolicy(),
        });
        const imageryLayer = new ImageryLayer(provider, {
          alpha: opacity,
          show: visible,
        });
        if (layer.raster_kind === "categorical") {
          imageryLayer.magnificationFilter = TextureMagnificationFilter.NEAREST;
        }
        viewer.imageryLayers.add(imageryLayer);
        existing.set(layer.id, { layer: imageryLayer, url: tileUrl });
      } else {
        current.layer.show = visible;
        current.layer.alpha = opacity;
      }
    }
  }, [layers, apiBaseUrl]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed() || !flyToLayer?.bounds_wgs84) return;
    const [west, south, east, north] = flyToLayer.bounds_wgs84;
    viewer.camera.flyTo({
      destination: Rectangle.fromDegrees(west, south, east, north),
      duration: 1.0,
    });
  }, [flyToLayer]);

  return <div ref={containerRef} style={{ width: "100%", height: "100%" }} />;
}
