import { Icon, type IconifyIcon } from "@iconify/react/offline";
import { findFileIcon } from "find-file-icon/catppuccin";
import { useEffect, useState } from "react";

import type { FileNode } from "./filesPane";

type IconSet = (typeof import("@iconify-json/catppuccin"))["icons"];

// Iconify distributes Macchiato colors; use the matching Latte colors on our light surfaces.
let iconSet: IconSet | null = null;
let colors: Map<string, string> | null = null;
let loading: Promise<void> | null = null;
const artworkCache = new Map<string, IconifyIcon | null>();

function ensureIcons(): Promise<void> {
  loading ??= Promise.all([import("@iconify-json/catppuccin"), import("@catppuccin/palette")]).then(
    ([{ icons }, { flavors }]) => {
      colors = new Map(
        flavors.macchiato.colorEntries.map(([name, color]) => [
          color.hex,
          flavors.latte.colors[name].hex,
        ]),
      );
      iconSet = icons;
    },
  );
  return loading;
}

function rawIcon(set: IconSet, key: string): IconifyIcon | null {
  const direct = set.icons[key];
  if (direct) return direct;
  const alias = set.aliases?.[key];
  if (!alias) return null;
  const { parent, ...overrides } = alias;
  const parentIcon = set.icons[parent];
  return parentIcon ? { ...parentIcon, ...overrides } : null;
}

function artwork(key: string): IconifyIcon | null {
  if (!iconSet || artworkCache.has(key)) return artworkCache.get(key) ?? null;
  const icon = rawIcon(iconSet, key);
  const transformed = icon
    ? {
        ...icon,
        body: icon.body.replace(/#[\da-f]{6}/gi, (color) => colors!.get(color) ?? color),
      }
    : null;
  artworkCache.set(key, transformed);
  return transformed;
}

export function EntryIcon({
  name,
  kind,
  expanded = false,
}: {
  name: string;
  kind: FileNode["kind"];
  expanded?: boolean;
}) {
  let iconName: string;
  if (kind === "symlink") iconName = "catppuccin:symlink";
  else if (kind === "submodule") iconName = "catppuccin:folder-git";
  else if (kind === "tree") {
    const folder = findFileIcon(name, "folder");
    iconName = expanded ? folder.expandedName : folder.name;
  } else iconName = findFileIcon(name, "file").name;

  const [loaded, setLoaded] = useState(() => iconSet !== null);
  useEffect(() => {
    if (loaded) return;
    let active = true;
    void ensureIcons().then(() => {
      if (active) setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [loaded]);

  if (!loaded) return <span className="entry-icon" aria-hidden="true" />;
  const icon = artwork(iconName.slice("catppuccin:".length));
  if (!icon) throw new Error(`Missing Catppuccin icon: ${iconName}`);
  return (
    <Icon
      icon={icon}
      className="entry-icon"
      data-expanded={kind === "tree" ? expanded : undefined}
      aria-hidden="true"
      width={16}
      height={16}
    />
  );
}

export default EntryIcon;
