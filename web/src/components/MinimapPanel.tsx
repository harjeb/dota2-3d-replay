import React, { useEffect, useRef } from 'react';
import { DOTA_WORLD_HALF } from '../engine/CoordinateSystem';
import type { EntityFrame, PingEvent } from '../engine/types';

interface Props {
  lang: 'zh' | 'en';
  entities: EntityFrame[];
  pings: PingEvent[];
  selectedEntityId: number | null;
  minimapImageUrl: string | null;
  getFrustumCorners: () => Array<{ x: number; y: number }>;
  onJumpToDota: (x: number, y: number) => void;
}

const SIZE = 210;

export const MinimapPanel: React.FC<Props> = ({
  lang,
  entities,
  pings,
  selectedEntityId,
  minimapImageUrl,
  getFrustumCorners,
  onJumpToDota,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bgImgRef = useRef<HTMLImageElement | null>(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    if (!minimapImageUrl) {
      bgImgRef.current = null;
      return;
    }
    const img = new Image();
    img.src = minimapImageUrl;
    img.onload = () => {
      bgImgRef.current = img;
    };
  }, [minimapImageUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const toPx = (x: number, y: number): [number, number] => [
      ((x + DOTA_WORLD_HALF) / (DOTA_WORLD_HALF * 2)) * SIZE,
      (1 - (y + DOTA_WORLD_HALF) / (DOTA_WORLD_HALF * 2)) * SIZE,
    ];

    ctx.clearRect(0, 0, SIZE, SIZE);

    // 1. Background map image or stylized schematic
    if (bgImgRef.current) {
      ctx.drawImage(bgImgRef.current, 0, 0, SIZE, SIZE);
      ctx.fillStyle = 'rgba(7, 10, 14, 0.22)';
      ctx.fillRect(0, 0, SIZE, SIZE);
    } else {
      ctx.fillStyle = '#0d131b';
      ctx.fillRect(0, 0, SIZE, SIZE);

      // Radiant & Dire halves
      ctx.fillStyle = 'rgba(66, 184, 116, 0.08)';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(SIZE, SIZE);
      ctx.lineTo(0, SIZE);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = 'rgba(218, 82, 69, 0.07)';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(SIZE, 0);
      ctx.lineTo(SIZE, SIZE);
      ctx.closePath();
      ctx.fill();

      // River diagonal
      ctx.strokeStyle = 'rgba(62, 134, 186, 0.45)';
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(SIZE, SIZE);
      ctx.stroke();

      // Bases
      ctx.fillStyle = 'rgba(66, 184, 116, 0.22)';
      ctx.fillRect(6, SIZE - 44, 38, 38);
      ctx.fillStyle = 'rgba(218, 82, 69, 0.22)';
      ctx.fillRect(SIZE - 44, 6, 38, 38);
    }

    // 2. Buildings, creeps, wards, heroes
    for (const e of entities) {
      if (e.al === 0) continue;
      const [px, py] = toPx(e.x, e.y);
      if (e.k === 'B') {
        ctx.fillStyle = e.tm === 2 ? '#42b874' : '#da5245';
        ctx.fillRect(px - 2.5, py - 2.5, 5, 5);
      } else if (e.k === 'C') {
        ctx.fillStyle = e.tm === 2 ? 'rgba(110, 224, 155, 0.65)' : 'rgba(235, 110, 98, 0.65)';
        ctx.fillRect(px - 1, py - 1, 2.2, 2.2);
      } else if (e.k === 'W') {
        ctx.fillStyle = '#e8be4a';
        ctx.beginPath();
        ctx.arc(px, py, 2.4, 0, Math.PI * 2);
        ctx.fill();
      } else if (e.k === 'N' && e.mhp > 3000) {
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(px, py, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    for (const e of entities) {
      if (e.k !== 'H' || e.al === 0) continue;
      const [px, py] = toPx(e.x, e.y);
      ctx.fillStyle = e.tm === 2 ? '#4be08a' : '#f26254';
      ctx.strokeStyle = e.id === selectedEntityId ? '#ffe082' : '#080b10';
      ctx.lineWidth = e.id === selectedEntityId ? 2 : 1.2;
      ctx.beginPath();
      ctx.arc(px, py, e.id === selectedEntityId ? 5 : 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // 3. Active map pings
    for (const pg of pings) {
      const [px, py] = toPx(pg.x, pg.y);
      ctx.strokeStyle = '#f4cf6b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 4. Current 3D camera frustum trapezoid
    const corners = getFrustumCorners();
    if (corners.length === 4) {
      ctx.strokeStyle = 'rgba(238, 242, 246, 0.85)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      corners.forEach((c, idx) => {
        const [px, py] = toPx(c.x, c.y);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.stroke();
    }
  }, [entities, pings, selectedEntityId, getFrustumCorners]);

  const jumpFromPointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const dx = u * (DOTA_WORLD_HALF * 2) - DOTA_WORLD_HALF;
    const dy = (1 - v) * (DOTA_WORLD_HALF * 2) - DOTA_WORLD_HALF;
    onJumpToDota(dx, dy);
  };

  return (
    <aside className="minimap-wrap hud-panel" aria-label="Interactive 3D Camera Minimap">
      <div className="minimap-head">
        <span>{lang === 'zh' ? '战术小地图' : 'Tactical Minimap'}</span>
        <span className="mono" style={{ fontSize: 10 }}>
          {lang === 'zh' ? '点击跳转镜头' : 'Click to pan'}
        </span>
      </div>
      <canvas
        ref={canvasRef}
        width={SIZE}
        height={SIZE}
        className="minimap-canvas"
        onPointerDown={(e) => {
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          jumpFromPointer(e);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) jumpFromPointer(e);
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
      />
    </aside>
  );
};
