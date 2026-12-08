import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SquareDashedMousePointer, X } from "lucide-react";
import { Modal } from "./components";
import { Tip, TipText } from "./Tip";
import { API_BASE } from "./api";
import { ImageViewer } from "./ImageViewer";
import { langTag, strings, useLanguage, useStrings } from "./i18n";
import "./image-input.css";

export const inputImageUrl = (agent: string, id: string, thumb = false) =>
  `${API_BASE}/api/agents/${encodeURIComponent(agent)}/images/${encodeURIComponent(id)}${thumb ? "?thumb=true" : ""}`;
/** An image to show: an Agent's own, or one read where `imageUrl` says (Home's, YN-134). */
type PreviewImage = { id: string; agentId?: string; name?: string };
// The attachments' own words (T-189); an image's name as it came.
const text = strings({
  open: (n: number, name: string) => `Open image ${n}: ${name}`,
  image: (n: number) => `Image ${n}`,
  attached: "Attached image",
  markUp: (n: number) => `Mark up image ${n}`,
  markUpBody: "Mark areas on this image",
  remove: (n: number) => `Remove image ${n}`,
  original: "Original image attached to this message",
  unavailable: "This saved image is unavailable. The original file may have been removed from this Core.",
  markUpButton: "Mark up",
  closeDialog: "Close dialog",
  pixels: (width: number, height: number) => `${width} × ${height} px`,
  /** A message's image shown whole (R-87): numbered as the user's words name them, "image 1, 2, 3". */
  figure: (n: number) => `Image ${n}`,
  openFigure: (n: number, name: string | null) => (name ? `Open image ${n}: ${name}` : `Open image ${n}`),
  missing: (n: number) => `Image ${n} unavailable`,
}, {
  open: (n, name) => `打开图片 ${n}：${name}`,
  image: (n) => `图片 ${n}`,
  attached: "附加的图片",
  markUp: (n) => `标注图片 ${n}`,
  markUpBody: "在这张图片上标出区域",
  remove: (n) => `移除图片 ${n}`,
  original: "此消息附带的原图",
  unavailable: "这张已保存的图片不可用，原文件可能已从此 Core 中移除。",
  markUpButton: "标注",
  closeDialog: "关闭对话框",
  pixels: (width, height) => `${width} × ${height} 像素`,
  figure: (n) => `图 ${n}`,
  openFigure: (n, name) => (name ? `打开图 ${n}：${name}` : `打开图 ${n}`),
  missing: (n) => `图 ${n} 取不到`,
});
export function ImageAttachments<Image extends PreviewImage>({
  images,
  onRemove,
  onAnnotate,
  annotateThumbnails = false,
  description,
  imageUrl,
  layout = "square",
}: {
  images: readonly Image[];
  onRemove?: (id: string) => void;
  /** Point & Fix (T-167): mark areas on an opened image. */
  onAnnotate?: (image: Image & PreviewImage) => void;
  /** Offer Mark up on each thumbnail too, as for images in a draft. */
  annotateThumbnails?: boolean;
  /** What the full preview shows, if not simply the original. */
  description?: string;
  /** Where an image is read, or its thumbnail: unset, its Agent's own images (`inputImageUrl`). */
  imageUrl?: (id: string, thumb: boolean) => string;
  /**
   * square: 52 px squares, cropped, as a draft and a conversation show them. whole (R-87): each thumbnail whole, at its
   * own proportions, numbered from 1 in the order given when there are several; one whose thumbnail cannot be read
   * keeps its place and number and says so, and still opens the viewer, which says why.
   */
  layout?: "square" | "whole";
}) {
  const [opened, setOpened] = useState<Image | null>(null);
  // The whole layout's number of the opened image, kept as clicked: the images may come again as new objects while
  // the viewer is open (a page that re-renders), so it is never looked up by identity.
  const [figure, setFigure] = useState(0);
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  const t = useStrings(text);
  const url = (image: PreviewImage, thumb = false) =>
    imageUrl ? imageUrl(image.id, thumb) : inputImageUrl(image.agentId ?? "", image.id, thumb);
  if (!images.length) return null;
  if (layout === "whole") {
    return (
      <div className="input-images" data-layout="whole">
        {images.map((image, i) => {
          const n = i + 1;
          const lost = missing.has(image.id);
          return (
            <div className="input-image" key={`${i}:${image.id}`} data-figure={n} data-missing={lost ? "" : undefined}>
              <button type="button" className="input-image-open" aria-label={lost ? `${t.openFigure(n, image.name || null)} · ${t.missing(n)}` : t.openFigure(n, image.name || null)} onClick={() => {
                setFigure(n);
                setOpened(image);
              }}>
                {lost ? (
                  <span className="input-image-missing">{t.missing(n)}</span>
                ) : (
                  <img
                    src={url(image, true)}
                    alt={image.name || t.figure(n)}
                    loading="lazy"
                    decoding="async"
                    onError={() => setMissing((was) => new Set(was).add(image.id))}
                  />
                )}
                {images.length > 1 && <span className="input-image-n" aria-hidden="true">{n}</span>}
              </button>
            </div>
          );
        })}
        <ImagePreview
          open={!!opened}
          src={opened ? url(opened) : ""}
          name={opened ? opened.name || t.figure(figure) : t.attached}
          description={description ?? t.original}
          unavailable={t.unavailable}
          onClose={() => setOpened(null)}
        />
      </div>
    );
  }
  return (
    <div className="input-images">
      {images.map((image, index) => (
        <div className="input-image" key={`${image.agentId ?? ""}:${image.id}`}>
          {/* A larger look and its name in the app's one tip (Tip.tsx), the
              Preview kind; its button already says the name. */}
          <Tip
            side="top"
            align="start"
            describe={false}
            className="input-image-hover"
            content={<>
              <img className="tip-image" src={url(image, true)} alt="" />
              <small className="tip-meta">{image.name || t.image(index + 1)}</small>
            </>}
          >
            <button
              type="button"
              className="input-image-open"
              aria-label={t.open(index + 1, image.name || t.attached)}
              onClick={() => setOpened(image)}
            >
              <img
                src={url(image, true)}
                alt={image.name || t.image(index + 1)}
                loading="lazy"
              />
            </button>
          </Tip>
          {onAnnotate && annotateThumbnails && (
            <Tip content={<TipText title="Point & Fix" body={t.markUpBody} />} describe={false}>
              <button
                type="button"
                className="input-image-markup"
                aria-label={t.markUp(index + 1)}
                onClick={() => onAnnotate(image)}
              >
                <SquareDashedMousePointer size={11} />
              </button>
            </Tip>
          )}
          {onRemove && (
            <button
              type="button"
              className="input-image-remove"
              aria-label={t.remove(index + 1)}
              onClick={() => {
                if (opened?.id === image.id) setOpened(null);
                onRemove(image.id);
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>
      ))}
      <ImagePreview
        open={!!opened}
        src={opened ? url(opened) : ""}
        name={opened?.name || t.attached}
        description={description ?? t.original}
        unavailable={t.unavailable}
        onClose={() => setOpened(null)}
        onAnnotate={onAnnotate && opened ? () => {
          const image = opened;
          setOpened(null);
          onAnnotate(image);
        } : undefined}
      />
    </div>
  );
}

/**
 * An image shown in the app, to zoom into and move around (T-20), with
 * Point & Fix when it is offered: the preview a conversation's images open
 * (T-31), and Home's Brief images too (T-177). Only the original image is
 * read; it loads when opened, and closing it drops the read.
 *
 * What the image shows comes first: its caption is the dialog's title, when
 * it has one. The file's name, its size in pixels once read, and the rest
 * of `description` follow on one line.
 */
export function ImagePreview({
  open,
  src,
  name,
  caption,
  description,
  unavailable,
  onClose,
  onAnnotate,
}: {
  open: boolean;
  src: string;
  name: string;
  caption?: string;
  description?: string;
  /** What to say when the image cannot be read. */
  unavailable: string;
  onClose: () => void;
  onAnnotate?: () => void;
}) {
  const [failed, setFailed] = useState("");
  const [size, setSize] = useState<{ src: string; width: number; height: number } | null>(null);
  const language = useLanguage();
  const t = text(language);
  // Each opening reads the image again: one that failed may be back.
  useEffect(() => {
    if (open) setFailed("");
  }, [open, src]);
  const pixels = size?.src === src ? t.pixels(size.width, size.height) : "";
  const details = [caption ? name : "", pixels, description ?? ""].filter(Boolean).join(" · ");
  // The preview has no trigger of its own, so closing it puts focus back on
  // what opened it: the thumbnail or Open (T-177). Taken before the dialog
  // moves focus into itself.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]);
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={caption || name}
      description={details || undefined}
      lang={langTag(language)}
      closeLabel={t.closeDialog}
      wide
      className="image-viewer-modal"
      onCloseAutoFocus={(event) => {
        const back = opener.current;
        if (back?.isConnected) {
          event.preventDefault();
          back.focus();
        }
      }}
    >
      {open && (
        // Its own viewer for each image: one image's zoom never carries over
        // (T-20). One that cannot be read says so there, with nothing to mark.
        <ImageViewer
          key={src}
          src={src}
          alt={caption || name}
          unreadable={unavailable}
          onError={() => setFailed(src)}
          onSize={(next) => setSize({ src, ...next })}
          actions={onAnnotate && failed !== src && (
            <button type="button" className="secondary-button input-image-annotate" onClick={onAnnotate}>
              <SquareDashedMousePointer size={14} aria-hidden="true" />
              <span className="image-viewer-action-label">{t.markUpButton}</span>
            </button>
          )}
        />
      )}
    </Modal>
  );
}
