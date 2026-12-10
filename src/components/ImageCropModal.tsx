import { useEffect, useRef, useState } from 'react';
import Cropper from 'cropperjs';
import 'cropperjs/dist/cropper.css';
import { Check, RotateCw } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { VStack } from '@astryxdesign/core/VStack';
import { renderFullExport } from '../lib/imageExport.ts';

export interface CroppedImageResult {
  url: string;
  base64: string;
  mimeType: 'image/jpeg';
  originalUrl: string;
}

const MAX_EXPORT_DIM = 1600;
const EXPORT_QUALITY = 0.88;
const PREVIEW_MAX_DIM = 1800;
const PREVIEW_QUALITY = 0.88;

function fitCanvasAndCropBox(cropper: Cropper, areaRatio = 0.88) {
  const container = cropper.getContainerData();
  const imgData = cropper.getImageData();
  if (!container.width || !container.height || !imgData.naturalWidth || !imgData.naturalHeight) return;

  // Clear the previous crop box before zooming so viewMode: 1 does not clamp rotated photos to pre-rotation box width
  cropper.clear();

  const curCanvas = cropper.getCanvasData();
  const isQuarterTurn = Math.abs(Math.round(imgData.rotate || 0) % 180) === 90;
  const effW = curCanvas.naturalWidth || (isQuarterTurn ? imgData.naturalHeight : imgData.naturalWidth);
  const effH = curCanvas.naturalHeight || (isQuarterTurn ? imgData.naturalWidth : imgData.naturalHeight);
  if (effW > 0 && effH > 0) {
    const fitScale = Math.min(container.width / effW, container.height / effH);
    cropper.zoomTo(fitScale);
    const nextCanvas = cropper.getCanvasData();
    cropper.setCanvasData({
      left: (container.width - nextCanvas.width) / 2,
      top: (container.height - nextCanvas.height) / 2,
    });
  }
  cropper.crop();
  fitCropBoxToCanvas(cropper, areaRatio);
}

function fitCropBoxToCanvas(cropper: Cropper, areaRatio = 0.88) {
  const container = cropper.getContainerData();
  const canvas = cropper.getCanvasData();
  if (!container.width || !container.height || !canvas.width || !canvas.height) return;

  const visLeft = Math.max(0, canvas.left);
  const visTop = Math.max(0, canvas.top);
  const visRight = Math.min(container.width, canvas.left + canvas.width);
  const visBottom = Math.min(container.height, canvas.top + canvas.height);
  const visW = Math.max(40, visRight - visLeft);
  const visH = Math.max(40, visBottom - visTop);

  const boxW = visW * areaRatio;
  const boxH = visH * areaRatio;
  cropper.setCropBoxData({
    left: visLeft + (visW - boxW) / 2,
    top: visTop + (visH - boxH) / 2,
    width: boxW,
    height: boxH,
  });
}

export function ImageCropModal({
  src,
  onConfirm,
  onCancel,
}: {
  src: string | null;
  onConfirm: (result: CroppedImageResult) => void;
  onCancel: () => void;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const cropperRef = useRef<Cropper | null>(null);
  const [exporting, setExporting] = useState(false);

  // Lock background page scroll while full-screen cropper is open
  useEffect(() => {
    if (!src) return;
    const prevOverflow = document.body.style.overflow;
    const prevOverscroll = document.body.style.overscrollBehavior;
    document.body.style.overflow = 'hidden';
    document.body.style.overscrollBehavior = 'contain';
    return () => {
      document.body.style.overflow = prevOverflow;
      document.body.style.overscrollBehavior = prevOverscroll;
    };
  }, [src]);

  useEffect(() => {
    if (!src) return;
    setExporting(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !exporting) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [src, exporting, onCancel]);

  useEffect(() => {
    if (!src || !imgRef.current) return;
    const img = imgRef.current;
    let cancelled = false;

    const init = () => {
      if (cancelled || !imgRef.current) return;
      cropperRef.current?.destroy();
      cropperRef.current = new Cropper(imgRef.current, {
        viewMode: 1,
        dragMode: 'crop',
        autoCropArea: 0.88,
        background: false,
        responsive: true,
        restore: true,
        checkOrientation: false,
        movable: true,
        rotatable: true,
        scalable: false,
        zoomable: true,
        zoomOnTouch: true,
        zoomOnWheel: false,
        cropBoxMovable: true,
        cropBoxResizable: true,
        toggleDragModeOnDblclick: false,
        guides: true,
        center: true,
        highlight: false,
        ready() {
          requestAnimationFrame(() => {
            if (!cancelled && cropperRef.current) {
              fitCanvasAndCropBox(cropperRef.current, 0.88);
            }
          });
        },
      });
    };

    if (img.complete && img.naturalWidth > 0) {
      requestAnimationFrame(init);
    } else {
      img.onload = () => requestAnimationFrame(init);
    }

    return () => {
      cancelled = true;
      img.onload = null;
      cropperRef.current?.destroy();
      cropperRef.current = null;
    };
  }, [src]);

  // Keep Cropper container synced only on real size changes (e.g. phone orientation flip)
  useEffect(() => {
    if (!src || !stageRef.current || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    let lastW = stageRef.current.clientWidth;
    let lastH = stageRef.current.clientHeight;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      if (Math.abs(rect.width - lastW) < 8 && Math.abs(rect.height - lastH) < 8) return;
      lastW = rect.width;
      lastH = rect.height;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (!cropperRef.current) return;
        window.dispatchEvent(new Event('resize'));
      });
    });
    observer.observe(stageRef.current);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [src]);

  if (!src) return null;

  const handleRotate90 = () => {
    const c = cropperRef.current;
    if (!c || exporting) return;
    c.clear();
    c.rotate(90);
    fitCanvasAndCropBox(c, 0.9);
  };

  const exportCanvas = (full: boolean) => {
    const c = cropperRef.current;
    if (!c || exporting) return;
    setExporting(true);
    requestAnimationFrame(() => {
      try {
        // [전체 사용] draws the whole photo at its current rotation. Cropper's crop box is clamped to the visible
        // container, so fitting it to a rotated photo taller than the stage cut the edges in wide layouts.
        const source = imgRef.current;
        const canvas =
          full && source && source.naturalWidth > 0
            ? renderFullExport(source, c.getImageData().rotate || 0, MAX_EXPORT_DIM)
            : c.getCroppedCanvas({
                maxWidth: MAX_EXPORT_DIM,
                maxHeight: MAX_EXPORT_DIM,
                fillColor: '#ffffff',
                imageSmoothingQuality: 'high',
              });
        if (!canvas) {
          setExporting(false);
          return;
        }
        const url = canvas.toDataURL('image/jpeg', EXPORT_QUALITY);
        // Release backing store RAM immediately on mobile browsers
        canvas.width = 0;
        canvas.height = 0;
        onConfirm({
          url,
          base64: url.split(',')[1] || '',
          mimeType: 'image/jpeg',
          originalUrl: src,
        });
      } finally {
        setExporting(false);
      }
    });
  };

  return (
    <div
      className="modal-bg crop-modal-bg"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !exporting) onCancel();
      }}
    >
      <div
        className="modal-box crop-modal-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="crop-modal-title"
      >
        <div className="modal-head crop-modal-head">
          <VStack gap={0.5} className="crop-modal-title-wrap">
            <h3 id="crop-modal-title">필요한 부분만 남기기</h3>
            <span className="hint crop-modal-subtitle">
              두 손가락 확대·모서리 드래그로 문제와 풀이만 남기면 인식 정확도가 높아집니다.
            </span>
          </VStack>
          <Button label="닫기" variant="ghost" size="lg" isDisabled={exporting} onClick={onCancel} />
        </div>
        <div ref={stageRef} className="modal-body crop-modal-stage">
          <div className="crop-modal-canvas-wrap">
            <img
              ref={imgRef}
              src={src}
              alt="자르기 대상 학생 풀이 사진"
              className="crop-modal-img"
              decoding="async"
            />
          </div>
        </div>
        <div className="modal-foot crop-modal-foot">
          <Button
            label="90도 회전"
            variant="secondary"
            size="lg"
            icon={<RotateCw size={15} />}
            isDisabled={exporting}
            onClick={handleRotate90}
          />
          <Button
            label="전체 사용"
            variant="secondary"
            size="lg"
            isDisabled={exporting}
            onClick={() => exportCanvas(true)}
          />
          <span className="crop-modal-cancel">
            <Button label="취소" variant="ghost" size="lg" isDisabled={exporting} onClick={onCancel} />
          </span>
          <span className="crop-modal-primary">
            <Button
              label={exporting ? '적용 중...' : '이 부분 사용'}
              variant="primary"
              size="lg"
              width="100%"
              icon={<Check size={16} />}
              isLoading={exporting}
              onClick={() => exportCanvas(false)}
            />
          </span>
        </div>
      </div>
    </div>
  );
}

function drawDownscaledToJpeg(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxDim: number,
  quality: number,
): string {
  const ratio = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(srcW * ratio));
  canvas.height = Math.max(1, Math.round(srcH * ratio));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('이미지 캔버스를 열 수 없습니다.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  canvas.width = 0;
  canvas.height = 0;
  return dataUrl;
}

/**
 * Downscales large phone camera photos (12MP–48MP) off the FileReader base64 path so
 * iOS Safari / Android Chrome stay smooth and low-memory before launching Cropper.
 */
export async function readFileAsDataUrl(file: File, maxDim = PREVIEW_MAX_DIM): Promise<string> {
  // Fast path: createImageBitmap decodes off the main thread and respects EXIF orientation
  if (typeof createImageBitmap === 'function') {
    try {
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
      try {
        return drawDownscaledToJpeg(bitmap, bitmap.width, bitmap.height, maxDim, PREVIEW_QUALITY);
      } finally {
        bitmap.close();
      }
    } catch {
      // Fall through to object URL / FileReader path for unsupported formats
    }
  }

  // Secondary path: Object URL avoids allocating a multi-megabyte base64 string for 12MP files
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.decoding = 'async';
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('사진을 열 수 없습니다.'));
        el.src = objectUrl;
      });
      if (typeof img.decode === 'function') {
        await img.decode().catch(() => {});
      }
      return drawDownscaledToJpeg(
        img,
        img.naturalWidth || img.width,
        img.naturalHeight || img.height,
        maxDim,
        PREVIEW_QUALITY,
      );
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  // Final fallback: FileReader
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const img = new Image();
      img.onload = () => {
        try {
          resolve(
            drawDownscaledToJpeg(
              img,
              img.naturalWidth || img.width,
              img.naturalHeight || img.height,
              maxDim,
              PREVIEW_QUALITY,
            ),
          );
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error('사진을 열 수 없습니다.'));
      img.src = String(fr.result || '');
    };
    fr.onerror = () => reject(new Error('사진을 읽을 수 없습니다.'));
    fr.readAsDataURL(file);
  });
}
