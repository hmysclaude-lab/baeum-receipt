import { useEffect, useRef } from 'react';
import Cropper from 'cropperjs';
import 'cropperjs/dist/cropper.css';
import { Check, RotateCw } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';

export interface CroppedImageResult {
  url: string;
  base64: string;
  mimeType: 'image/jpeg';
  originalUrl: string;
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
  const imgRef = useRef<HTMLImageElement | null>(null);
  const cropperRef = useRef<Cropper | null>(null);

  useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [src, onCancel]);

  useEffect(() => {
    if (!src || !imgRef.current) return;
    const img = imgRef.current;
    const init = () => {
      cropperRef.current?.destroy();
      cropperRef.current = new Cropper(img, {
        viewMode: 1,
        dragMode: 'crop',
        autoCropArea: 0.9,
        background: false,
        responsive: true,
        zoomOnWheel: false,
        toggleDragModeOnDblclick: false,
      });
    };
    if (img.complete) init();
    else img.onload = init;
    return () => {
      cropperRef.current?.destroy();
      cropperRef.current = null;
    };
  }, [src]);

  if (!src) return null;

  const exportCanvas = (full: boolean) => {
    const c = cropperRef.current;
    if (!c) return;
    if (full) {
      const cd = c.getCanvasData();
      c.setCropBoxData({ left: cd.left, top: cd.top, width: cd.width, height: cd.height });
    }
    const canvas = c.getCroppedCanvas({
      maxWidth: 1600,
      maxHeight: 1600,
      fillColor: '#ffffff',
      imageSmoothingQuality: 'high',
    });
    const url = canvas.toDataURL('image/jpeg', 0.88);
    onConfirm({
      url,
      base64: url.split(',')[1] || '',
      mimeType: 'image/jpeg',
      originalUrl: src,
    });
  };

  return (
    <div
      className="modal-bg"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="modal-box"
        style={{ width: 'min(720px, 100%)' }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="crop-modal-title"
      >
        <div className="modal-head">
          <div>
            <h3 id="crop-modal-title">필요한 부분만 남기기</h3>
            <span className="hint">문제와 학생 풀이만 남기고 자르면 인식 정확도가 높아집니다.</span>
          </div>
          <Button label="닫기" variant="ghost" size="lg" onClick={onCancel} />
        </div>
        <div className="modal-body" style={{ maxHeight: '62dvh', background: '#141923', padding: 12 }}>
          <img ref={imgRef} src={src} alt="자르기 대상 학생 풀이 사진" style={{ display: 'block', maxWidth: '100%' }} />
        </div>
        <div className="modal-foot">
          <Button
            label="90도 회전"
            variant="secondary"
            size="lg"
            icon={<RotateCw size={15} />}
            onClick={() => {
              const c = cropperRef.current;
              if (!c) return;
              c.rotate(90);
              const cd = c.getCanvasData();
              c.setCropBoxData({ left: cd.left, top: cd.top, width: cd.width, height: cd.height });
            }}
          />
          <Button label="전체 사용" variant="secondary" size="lg" onClick={() => exportCanvas(true)} />
          <Button label="취소" variant="ghost" size="lg" onClick={onCancel} />
          <Button
            label="이 부분 사용"
            variant="primary"
            size="lg"
            icon={<Check size={16} />}
            onClick={() => exportCanvas(false)}
          />
        </div>
      </div>
    </div>
  );
}

export function readFileAsDataUrl(file: File, maxDim = 2400): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const img = new Image();
      img.onload = () => {
        const ratio = Math.min(1, maxDim / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * ratio);
        canvas.height = Math.round(img.height * ratio);
        const ctx = canvas.getContext('2d');
        if (!ctx) return reject(new Error('이미지 캔버스를 열 수 없습니다.'));
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.92));
      };
      img.onerror = () => reject(new Error('사진을 열 수 없습니다.'));
      img.src = String(fr.result || '');
    };
    fr.onerror = () => reject(new Error('사진을 읽을 수 없습니다.'));
    fr.readAsDataURL(file);
  });
}
