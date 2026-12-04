import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import type { KeyboardEvent } from "react";

export type RevisionOption = {
  readonly value: string;
  readonly label: string;
  readonly checkedOut?: boolean;
  readonly kind: "head" | "branch" | "tag" | "commit" | "expression";
};

type RevisionPickerProps = {
  readonly options: readonly RevisionOption[];
  readonly revision: string;
  readonly onRevision: (value: string) => void;
  readonly onOpenChange: (open: boolean) => void;
};

const tabs = ["Branches", "Tags"] as const;
type RevisionTab = (typeof tabs)[number];

function RevisionIcon({ kind }: { kind: RevisionOption["kind"] }) {
  return (
    <svg
      className="ui-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "tag" ? (
        <path d="M4 4h8l8 8-8 8-8-8zM8 8h.01" />
      ) : kind === "commit" || kind === "expression" || kind === "head" ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M3 12h5m8 0h5" />
        </>
      ) : (
        <>
          <circle cx="6" cy="5" r="2" />
          <circle cx="6" cy="19" r="2" />
          <circle cx="18" cy="5" r="2" />
          <path d="M6 7v10m12-10a9 9 0 0 1-9 9H6" />
        </>
      )}
    </svg>
  );
}

export function RevisionPicker({
  options,
  revision,
  onRevision,
  onOpenChange,
}: RevisionPickerProps) {
  const id = useId();
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);
  const activePanel = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<RevisionTab | null>(null);
  const open = tab !== null;
  const current = options.find((option) => option.value === revision);
  const label = current?.kind === "tag" ? `tag: ${current.label}` : (current?.label ?? revision);

  useLayoutEffect(() => {
    if (tab === null) return;
    activeTab.current?.focus();
    const panel = activePanel.current;
    const selected = panel?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if (panel && selected) {
      panel.scrollTop = Math.max(
        0,
        selected.offsetTop + selected.offsetHeight - panel.clientHeight,
      );
    }
  }, [tab]);

  useEffect(() => {
    if (!open) return;
    onOpenChange(true);
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setTab(null);
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      onOpenChange(false);
    };
  }, [open, onOpenChange]);

  function closeAndFocus() {
    setTab(null);
    trigger.current?.focus();
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, name: RevisionTab) {
    let next: RevisionTab;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowRight":
        next = name === "Branches" ? "Tags" : "Branches";
        break;
      case "Home":
        next = "Branches";
        break;
      case "End":
        next = "Tags";
        break;
      default:
        return;
    }
    event.preventDefault();
    setTab(next);
  }

  return (
    <div
      className="revision-picker"
      ref={picker}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          setTab(null);
        }
      }}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          closeAndFocus();
        }
      }}
    >
      <button
        type="button"
        className="revision-trigger"
        ref={trigger}
        aria-label={`Revision: ${label}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={label}
        onClick={() => setTab(open ? null : current?.kind === "tag" ? "Tags" : "Branches")}
      >
        <RevisionIcon kind={current?.kind ?? "head"} />
        <span className="revision-name">{label}</span>
        <span className="revision-caret" aria-hidden="true" />
      </button>
      {open && (
        <div className="revision-popover" id={id}>
          <div className="revision-tabs" role="tablist" aria-label="Revision type">
            {tabs.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                id={`${id}-${name}-tab`}
                ref={tab === name ? activeTab : undefined}
                aria-selected={tab === name}
                aria-controls={`${id}-${name}-panel`}
                tabIndex={tab === name ? 0 : -1}
                onClick={() => setTab(name)}
                onKeyDown={(event) => moveTab(event, name)}
              >
                {name}
              </button>
            ))}
          </div>
          {tabs.map((name) => {
            const entries = options.filter(
              (option) => (option.kind === "tag") === (name === "Tags"),
            );
            return (
              <div
                key={name}
                role="tabpanel"
                className="revision-panel"
                ref={tab === name ? activePanel : undefined}
                id={`${id}-${name}-panel`}
                aria-labelledby={`${id}-${name}-tab`}
                hidden={tab !== name}
                tabIndex={entries.length === 0 ? 0 : undefined}
              >
                {entries.length === 0 ? (
                  <p className="revision-empty">No tags</p>
                ) : (
                  <ul className="revision-list">
                    {entries.map((option) => (
                      <li key={option.value}>
                        <button
                          type="button"
                          className="revision-row"
                          aria-current={option.value === revision ? true : undefined}
                          title={option.label}
                          onClick={() => {
                            closeAndFocus();
                            if (option.value !== revision) onRevision(option.value);
                          }}
                        >
                          <span className="revision-check" aria-hidden="true" />
                          <span className="revision-name">{option.label}</span>
                          {option.checkedOut && (
                            <>
                              {" "}
                              <span className="revision-checkout">Checked out</span>
                            </>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
