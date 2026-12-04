import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import {
  brandImageUrl, fetchBrandImages, MAX_BRAND_IMAGE_BYTES, saveBrandImage,
} from "../api/branding";
import type { BrandImages, BrandSlot } from "../api/branding";

const LABELS = { logo: "图标", title: "标题" } as const;
const SLOTS = ["logo", "title"] as const;
const FILE_TYPES = "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp";

interface BrandMenu {
  slot: BrandSlot;
  anchor: HTMLAnchorElement;
  x: number;
  y: number;
}

export function BrandLink() {
  const [images, setImages] = useState<BrandImages | null>(null);
  const [broken, setBroken] = useState<Partial<BrandImages>>({});
  const [menu, setMenu] = useState<BrandMenu | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadSlot = useRef<BrandSlot>("logo");

  useEffect(() => {
    const controller = new AbortController();
    void fetchBrandImages(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setImages(value);
      })
      .catch(() => {
        // Older controllers and temporary failures still show the built-in brand.
      });
    return () => controller.abort();
  }, []);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) return;
    element.style.left = Math.max(8, Math.min(menu.x, window.innerWidth - element.offsetWidth - 8)) + "px";
    element.style.top = Math.max(8, Math.min(menu.y, window.innerHeight - element.offsetHeight - 8)) + "px";
    element.querySelector("button")?.focus();

    const dismiss = () => setMenu(null);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !element.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [menu]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.error ? 6500 : 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function openMenu(slot: BrandSlot, anchor: HTMLAnchorElement, x?: number, y?: number) {
    if (saving) return;
    const bounds = anchor.getBoundingClientRect();
    setMenu({ slot, anchor, x: x ?? bounds.left, y: y ?? bounds.bottom });
  }

  function closeMenu() {
    setMenu(null);
    menu?.anchor.focus();
  }

  function handleMenuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      closeMenu();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const actions = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const [first] = actions;
      const last = actions.at(-1);
      const next = event.key === "Home" || (event.key !== "End" && document.activeElement === last)
        ? first : last;
      next?.focus();
    }
  }

  async function updateImage(slot: BrandSlot, file?: File) {
    if (saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const version = await saveBrandImage(slot, file);
      setImages((current) => current && { ...current, [slot]: version });
      setNotice({ text: "页眉" + LABELS[slot] + (file ? "已更换" : "已恢复默认"), error: false });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "保存页眉图片失败，请重试", error: true });
    } finally {
      setSaving(false);
    }
  }

  function selectImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (file.size === 0 || file.size > MAX_BRAND_IMAGE_BYTES) {
      setNotice({ text: file.size === 0 ? "图片文件为空" : "图片不能大于 5 MiB", error: true });
      return;
    }
    void updateImage(uploadSlot.current, file);
  }

  return (
    <div className="brand">
      {SLOTS.map((slot) => {
        const version = images?.[slot];
        const label = LABELS[slot];
        return (
          <a
            key={slot}
            className={"brand__" + slot}
            href="#/overview"
            aria-label={"EasyManage " + label + "，返回设备总览"}
            aria-haspopup={images ? "menu" : undefined}
            title={images ? "右键更换" + label + "（Shift+F10）" : undefined}
            onContextMenu={(event) => {
              if (!images) return;
              event.preventDefault();
              const fromKeyboard = event.button !== 2 && !event.clientX && !event.clientY;
              openMenu(slot, event.currentTarget, fromKeyboard ? undefined : event.clientX, fromKeyboard ? undefined : event.clientY);
            }}
            onKeyDown={(event) => {
              if (images && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
                event.preventDefault();
                openMenu(slot, event.currentTarget);
              }
            }}
          >
            {version && broken[slot] !== version ? (
              <img
                key={version}
                src={brandImageUrl(slot, version)}
                alt=""
                draggable={false}
                onError={() => setBroken((current) => ({ ...current, [slot]: version }))}
              />
            ) : slot === "logo" ? <span>E</span> : <strong>EasyManage</strong>}
          </a>
        );
      })}
      <input ref={fileInput} type="file" hidden accept={FILE_TYPES} onChange={selectImage} />
      {menu && createPortal((
        <div
          ref={menuRef}
          className="brand-menu"
          role="menu"
          aria-label={"页眉" + LABELS[menu.slot] + "操作"}
          onKeyDown={handleMenuKeys}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            title="支持 PNG、JPEG 和 WebP，每张最大 5 MiB"
            onClick={() => {
              uploadSlot.current = menu.slot;
              closeMenu();
              fileInput.current?.click();
            }}
          >上传自定义图片…</button>
          <button
            type="button"
            role="menuitem"
            disabled={!images?.[menu.slot]}
            onClick={() => {
              closeMenu();
              void updateImage(menu.slot);
            }}
          >恢复默认</button>
        </div>
      ), document.body)}
      {(saving || notice) && createPortal(
        <p className="brand-feedback" role={notice?.error ? "alert" : "status"}>
          {saving ? "正在保存页眉图片…" : notice?.text}
        </p>,
        document.body,
      )}
    </div>
  );
}
