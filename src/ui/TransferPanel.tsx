import { useEffect, useRef, useState } from "react";
import type { ConnectionPath } from "../../shared/protocol";
import type { GSendClient, Snapshot } from "../core/client";
import { directPickerSupported, formatBytes, maxFileBytes } from "../core/sink";
import type { TextMessage, TransferView } from "../core/transfer";
import { useI18n, type MessageKey, type Translator } from "../i18n";
import { DropOverlay, useWindowDrop, useWindowPaste } from "./drop";
import TextBox from "./TextBox";

interface Props {
  client: GSendClient;
  state: Snapshot;
}

type DirectionFilter = "all" | "receive" | "send";
type SortOrder = "newest" | "oldest";

type TimelineItem =
  | { kind: "file"; seq: number; at: number; direction: "send" | "receive"; transfer: TransferView }
  | { kind: "text"; seq: number; at: number; direction: "send" | "receive"; message: TextMessage };

const HIDE_HISTORY_KEY = "gsend.hideHistory";

function readHideHistory(): boolean {
  try {
    return localStorage.getItem(HIDE_HISTORY_KEY) === "1";
  } catch {
    return false;
  }
}

function writeHideHistory(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(HIDE_HISTORY_KEY, "1");
    else localStorage.removeItem(HIDE_HISTORY_KEY);
  } catch {
    // Storage disabled.
  }
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export default function TransferPanel({ client, state }: Props) {
  const i18n = useI18n();
  const { t, tm } = i18n;
  const fileInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [joinDismissed, setJoinDismissed] = useState(false);
  const [filter, setFilter] = useState<DirectionFilter>("all");
  const [sort, setSort] = useState<SortOrder>("newest");
  const [historyHidden, setHistoryHidden] = useState<boolean>(readHideHistory);

  const toggleHistoryHidden = () => {
    setHistoryHidden((prev) => {
      const next = !prev;
      writeHideHistory(next);
      return next;
    });
  };

  const peerLabel =
    state.devices.find((device) => device.id === state.peerDevice)?.name ??
    state.pairing?.name ??
    null;

  const allItems: TimelineItem[] = [
    ...state.outgoing.map((transfer) => ({
      kind: "file" as const,
      seq: transfer.seq,
      at: transfer.startedAt,
      direction: "send" as const,
      transfer,
    })),
    ...state.incoming.map((transfer) => ({
      kind: "file" as const,
      seq: transfer.seq,
      at: transfer.startedAt,
      direction: "receive" as const,
      transfer,
    })),
    ...state.texts.map((message) => ({
      kind: "text" as const,
      seq: message.seq,
      at: message.at,
      direction: message.mine ? ("send" as const) : ("receive" as const),
      message,
    })),
  ];

  const receivedCount = allItems.filter((item) => item.direction === "receive").length;
  const sentCount = allItems.filter((item) => item.direction === "send").length;

  const visibleItems = allItems
    .filter((item) => filter === "all" || item.direction === filter)
    .sort((a, b) => (sort === "newest" ? b.seq - a.seq : a.seq - b.seq));

  const upBytes = state.outgoing.reduce((sum, row) => sum + row.transferred, 0);
  const downBytes = state.incoming.reduce((sum, row) => sum + row.transferred, 0);
  const itemCount = allItems.length;
  // One file has its own button right there; the shortcut earns its place from two up.
  const unsaved = state.incoming.filter((row) => row.status === "done" && row.downloadUrl && !row.downloaded).length;
  const activeTransfers = [...state.outgoing, ...state.incoming].filter(
    (row) => row.status === "active" || row.status === "pending",
  );
  const activeTotalBytes = activeTransfers.reduce((sum, row) => sum + row.size, 0);
  const activeDoneBytes = activeTransfers.reduce((sum, row) => sum + row.transferred, 0);
  const activePct = activeTotalBytes > 0 ? Math.min(100, Math.floor((activeDoneBytes / activeTotalBytes) * 100)) : 0;

  const send = (list: Iterable<File> | null) => {
    if (!list) return;
    const picked = [...list];
    if (picked.length > 0) client.sendFiles(picked);
    if (fileInput.current) fileInput.current.value = "";
  };

  const dragging = useWindowDrop(send);
  useWindowPaste(send);

  const submitText = () => {
    if (!draft.trim()) return;
    client.sendText(draft);
    setDraft("");
  };

  return (
    <section className="session">
      {dragging && <DropOverlay label={t("transfer.dropRelease")} />}

      <div className="session__main">
        <div className="session-head">
          <h2>{t("transfer.session")}</h2>
          <span className="session-head__meta">
            {t("transfer.sessionMeta", { count: itemCount, up: formatBytes(upBytes), down: formatBytes(downBytes) })}
          </span>
          <div className="session-head__actions">
            {!historyHidden && unsaved > 1 && (
              <button type="button" className="btn btn--small" onClick={() => void client.saveAll()}>
                {t("transfer.saveAll")} · {unsaved}
              </button>
            )}
            <button
              type="button"
              className={historyHidden ? "btn btn--small history-toggle" : "btn btn--ghost btn--small history-toggle"}
              aria-pressed={historyHidden}
              onClick={toggleHistoryHidden}
            >
              <svg className="history-toggle__icon" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
                {historyHidden ? (
                  <>
                    <path
                      d="M2.2 10C4 6.6 6.8 4.8 10 4.8S16 6.6 17.8 10C16 13.4 13.2 15.2 10 15.2S4 13.4 2.2 10Z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                    <circle cx="10" cy="10" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.7" />
                  </>
                ) : (
                  <>
                    <path
                      d="M2.2 10C4 6.6 6.8 4.8 10 4.8S16 6.6 17.8 10C16 13.4 13.2 15.2 10 15.2S4 13.4 2.2 10Z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                    <path d="M3.5 16.5L16.5 3.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                  </>
                )}
              </svg>
              <span>{t(historyHidden ? "transfer.showHistory" : "transfer.hideHistory")}</span>
            </button>
          </div>
        </div>

        {/*
          What replaced the approval screen: the sender is told the instant a device is
          through, with the kill switch in the same breath rather than a step earlier.
        */}
        {state.mode === "code" && state.role === "host" && state.channelsOpen && !joinDismissed && (
          <div className="alert alert__row" role="status">
            <span>{t("transfer.peerJoined")}</span>
            <button type="button" className="btn btn--danger btn--small" onClick={() => client.leave()}>
              {t("transfer.stop")}
            </button>
            <button type="button" className="btn btn--text" onClick={() => setJoinDismissed(true)}>
              {t("transfer.dismiss")}
            </button>
          </div>
        )}

        {state.notice && (
          <p className="alert alert--soft" onClick={() => client.dismissNotice()}>
            {tm(state.notice)}
          </p>
        )}

        {/*
          Remembering is offered, never assumed: sending someone one file by code should
          not put them in this device list for good. Both people have to ask.
        */}
        {state.pairing && (
          <div className="sheet remember">
            <p>{t(`remember.${state.pairing.offer}`, { name: state.pairing.name })}</p>
            {(state.pairing.offer === "open" || state.pairing.offer === "asked") && (
              <button
                type="button"
                className={state.pairing.offer === "asked" ? "btn btn--small" : "btn btn--ghost btn--small"}
                onClick={() => client.rememberPeer()}
              >
                {t(state.pairing.offer === "asked" ? "remember.agree" : "remember.ask")}
              </button>
            )}
          </div>
        )}

        {historyHidden ? (
          <div className="history-hidden" role="status">
            <div className="history-hidden__body">
              <div className="history-hidden__head">
                <svg className="history-hidden__icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
                  <path
                    d="M2.2 10C4 6.6 6.8 4.8 10 4.8S16 6.6 17.8 10C16 13.4 13.2 15.2 10 15.2S4 13.4 2.2 10Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                  />
                  <path d="M3.5 16.5L16.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                <strong>{t("transfer.historyHiddenTitle")}</strong>
              </div>
              <p className="history-hidden__desc">
                {itemCount > 0
                  ? t("transfer.historyHiddenBody", { count: itemCount })
                  : t("transfer.historyHiddenEmpty")}
              </p>
              {activeTransfers.length > 0 && (
                <div className="history-hidden__progress">
                  <span className="history-hidden__live">
                    <span className="live-tag__dot" aria-hidden="true" />
                    {t("transfer.historyHiddenActive", { active: activeTransfers.length, pct: activePct })}
                  </span>
                  <span
                    className="pbar"
                    role="progressbar"
                    aria-label={t("transfer.historyHiddenTitle")}
                    aria-valuenow={activePct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <span className="pbar__fill" style={{ width: `${activePct}%` }} />
                  </span>
                </div>
              )}
              {unsaved > 0 && (
                <p className="history-hidden__unsaved">
                  {t("transfer.historyHiddenUnsaved", { count: unsaved })}
                </p>
              )}
            </div>
            <div className="history-hidden__actions">
              {unsaved > 0 && (
                <button type="button" className="btn btn--small" onClick={() => void client.saveAll()}>
                  {unsaved > 1 ? `${t("transfer.saveAll")} · ${unsaved}` : t("transfer.save")}
                </button>
              )}
              <button type="button" className="btn btn--ghost btn--small" onClick={toggleHistoryHidden}>
                {t("transfer.showHistory")}
              </button>
            </div>
          </div>
        ) : (
          <>
            {itemCount > 0 && (
              <div className="timeline-bar" aria-label={t("transfer.session")}>
                <div className="timeline-bar__filters" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter === "all"}
                    className={filter === "all" ? "filter-pill filter-pill--active" : "filter-pill"}
                    onClick={() => setFilter("all")}
                  >
                    {t("transfer.filterAll", { count: itemCount })}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter === "receive"}
                    className={
                      filter === "receive"
                        ? "filter-pill filter-pill--receive filter-pill--active"
                        : "filter-pill filter-pill--receive"
                    }
                    onClick={() => setFilter("receive")}
                  >
                    ↓ {t("transfer.filterReceive", { count: receivedCount })}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter === "send"}
                    className={
                      filter === "send"
                        ? "filter-pill filter-pill--send filter-pill--active"
                        : "filter-pill filter-pill--send"
                    }
                    onClick={() => setFilter("send")}
                  >
                    ↑ {t("transfer.filterSend", { count: sentCount })}
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn--text timeline-bar__sort"
                  onClick={() => setSort((cur) => (cur === "newest" ? "oldest" : "newest"))}
                >
                  {t(sort === "newest" ? "transfer.sortNewest" : "transfer.sortOldest")}
                </button>
              </div>
            )}

            {itemCount === 0 && <p className="empty">{t("transfer.empty")}</p>}
            {itemCount > 0 && visibleItems.length === 0 && <p className="empty">{t("transfer.filterEmpty")}</p>}

            {visibleItems.length > 0 && (
              <ol className="transfers timeline">
                {visibleItems.map((item) =>
                  item.kind === "file" ? (
                    <TransferRow
                      key={`f-${item.transfer.id}`}
                      transfer={item.transfer}
                      client={client}
                      i18n={i18n}
                      peerName={peerLabel}
                    />
                  ) : (
                    <TextTimelineRow
                      key={`t-${item.message.id}`}
                      message={item.message}
                      i18n={i18n}
                      peerName={peerLabel}
                    />
                  ),
                )}
              </ol>
            )}
          </>
        )}
      </div>

      <aside className="session__aside">
        <div className="dropzone">
          <svg className="arrow-up" viewBox="0 0 30 36" aria-hidden="true">
            <path
              d="M15 33 C14 24 16 14 15 4 M5 13 C9 10 12 7 15 3 C18 7 21 10 25 13"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <p>{t("transfer.dropAnywhere")}</p>
          <small>{t("transfer.pasteHint")}</small>
          <button type="button" className="btn btn--ghost" onClick={() => fileInput.current?.click()}>
            {t("transfer.chooseFiles")}
          </button>
          <input ref={fileInput} type="file" multiple hidden onChange={(event) => send(event.target.files)} />
        </div>

        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            submitText();
          }}
        >
          <TextBox
            value={draft}
            onChange={setDraft}
            onEnter={submitText}
            enterKeyHint="send"
            placeholder={t("transfer.textPlaceholder")}
            label={t("transfer.textLabel")}
          />
          <button type="submit" className="btn" disabled={!draft.trim()}>
            {t("transfer.send")}
          </button>
        </form>

        {!state.savingTo && directPickerSupported() && (
          <button type="button" className="btn btn--ghost" onClick={() => void client.chooseFolder()}>
            {t("transfer.chooseFolder")}
          </button>
        )}

        <SessionFacts client={client} state={state} i18n={i18n} />
        {/* Explain whichever relay route is active: fast E2EE R2 vs slower TURN fallback. */}
        {state.path === "relay-r2" && <p className="aside-note">{t("transfer.relayR2Note")}</p>}
        {state.path === "relay" && <p className="aside-note">{t("transfer.relayNote")}</p>}
        {!state.savingTo && <p className="aside-note">{t("transfer.limitNote")}</p>}
        <p className="aside-note">
          {state.savingTo ? t("transfer.saveFolder", { folder: state.savingTo }) : t("transfer.saveBrowser")}
        </p>
      </aside>
    </section>
  );
}

/** The measured route, not whether relay servers were on offer. */
const ROUTE: Record<ConnectionPath, MessageKey> = {
  lan: "route.lan",
  internet: "route.internet",
  "relay-r2": "route.relayR2",
  relay: "route.relay",
  unknown: "route.unknown",
};

function RouteInfo({ activePath, i18n }: { activePath: ConnectionPath | null; i18n: Translator }) {
  const { t } = i18n;
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const boxRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const toggle = () => {
    setOpen((cur) => {
      if (!cur && boxRef.current) {
        const rect = boxRef.current.getBoundingClientRect();
        const below = window.innerHeight - rect.bottom;
        setOpenUp(below < 460 && rect.top > below);
      }
      return !cur;
    });
  };

  const isFast = activePath === "relay-r2";
  const isDirect = activePath === "lan" || activePath === "internet";
  const isTurn = activePath === "relay";

  return (
    <span className="route-info" ref={boxRef}>
      <button
        type="button"
        className="info-btn info-btn--sm"
        aria-label={t("transfer.routeInfoLabel")}
        aria-expanded={open}
        onClick={toggle}
      >
        !
      </button>
      {open && (
        <div className={openUp ? "info-popover route-popover route-popover--up" : "info-popover route-popover"} role="note">
          <p className="info-popover__title">{t("transfer.routeInfoTitle")}</p>
          <ul className="route-guide">
            <li className={isFast ? "route-guide__item route-guide__item--active" : "route-guide__item"}>
              <div className="route-guide__head">
                <strong>{t("transfer.routeInfoFastTitle")}</strong>
                {isFast && <span className="route-guide__tag">{t("transfer.routeInfoActive")}</span>}
              </div>
              <p>{t("transfer.routeInfoFastBody")}</p>
            </li>
            <li className={isDirect ? "route-guide__item route-guide__item--active" : "route-guide__item"}>
              <div className="route-guide__head">
                <strong>{t("transfer.routeInfoDirectTitle")}</strong>
                {isDirect && <span className="route-guide__tag">{t("transfer.routeInfoActive")}</span>}
              </div>
              <p>{t("transfer.routeInfoDirectBody")}</p>
            </li>
            <li className={isTurn ? "route-guide__item route-guide__item--active" : "route-guide__item"}>
              <div className="route-guide__head">
                <strong>{t("transfer.routeInfoTurnTitle")}</strong>
                {isTurn && <span className="route-guide__tag">{t("transfer.routeInfoActive")}</span>}
              </div>
              <p>{t("transfer.routeInfoTurnBody")}</p>
            </li>
          </ul>
          <p className="route-guide__foot">{t("transfer.routeInfoHow")}</p>
        </div>
      )}
    </span>
  );
}

function SessionFacts({ client, state, i18n }: { client: GSendClient; state: Snapshot; i18n: Translator }) {
  const { t } = i18n;
  // A device session was never named by a code, so the last line says which paired
  // device this is instead.
  const named = state.devices.find((device) => device.id === state.peerDevice);
  return (
    <dl className="facts">
      <dt className="fact-route__label">
        <span>{t("transfer.route")}</span>
        <RouteInfo activePath={state.path} i18n={i18n} />
      </dt>
      <dd className="fact-route__val">
        <span>{state.path ? t(ROUTE[state.path]) : "—"}</span>
        {state.channelsOpen && state.path === "relay-r2" && (
          <button type="button" className="btn btn--text" onClick={() => client.switchToDirect()}>
            {t("transfer.switchToDirect")}
          </button>
        )}
        {state.channelsOpen && state.path && state.path !== "relay-r2" && !state.p2pOnly && (
          <button type="button" className="btn btn--text" onClick={() => client.switchToFastRelay()}>
            {t("transfer.switchToFastRelay")}
          </button>
        )}
      </dd>
      <dt>{t("transfer.savingIn")}</dt>
      <dd>{state.savingTo ?? t("transfer.browser")}</dd>
      {state.peerMaxReceiveBytes !== undefined && (
        <>
          <dt>{t("transfer.peerLimit")}</dt>
          <dd>
            {state.peerMaxReceiveBytes === null
              ? t("transfer.limitDisk")
              : formatBytes(state.peerMaxReceiveBytes)}
          </dd>
        </>
      )}
      <dt>{t("transfer.limit")}</dt>
      <dd>{state.savingTo ? t("transfer.limitDisk") : formatBytes(maxFileBytes())}</dd>
      {state.mode === "group" ? (
        <>
          <dt>{t("transfer.paired")}</dt>
          <dd>{named?.name ?? state.peerDevice ?? "—"}</dd>
        </>
      ) : (
        <>
          <dt>{t("pairing.code")}</dt>
          <dd>{t("transfer.burned", { code: state.code ?? "----" })}</dd>
        </>
      )}
    </dl>
  );
}

function CopyButton({ text, i18n }: { text: string; i18n: Translator }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn--ghost btn--small"
      onClick={() =>
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => {})
      }
    >
      {copied ? i18n.t("host.linkCopied") : i18n.t("transfer.copy")}
    </button>
  );
}

function TextTimelineRow({
  message,
  i18n,
  peerName,
}: {
  message: TextMessage;
  i18n: Translator;
  peerName: string | null;
}) {
  const { t } = i18n;
  const dirLabel = message.mine
    ? `↑ ${t("transfer.dirSend")}`
    : `↓ ${peerName ? t("transfer.dirReceiveFrom", { name: peerName }) : t("transfer.dirReceive")}`;

  return (
    <li className={message.mine ? "trow trow--send trow--text" : "trow trow--receive trow--text"}>
      <span className="trow__dir">
        <span className={message.mine ? "dir-badge dir-badge--send" : "dir-badge dir-badge--receive"} title={dirLabel}>
          {dirLabel}
        </span>
      </span>
      <div className="trow__main">
        <p className="trow__text">{message.body}</p>
      </div>
      <div className="trow__tools">
        <CopyButton text={message.body} i18n={i18n} />
      </div>
      <span className="trow__order">
        #{message.seq} · {formatClock(message.at)}
      </span>
    </li>
  );
}

/* ── progress rows ─────────────────────────────────────────────────────── */

interface RateState {
  at: number;
  bytes: number;
  rate: number;
}

/**
 * Rate and ETA are derived in the view from progress deltas, smoothed with an
 * EMA so the number reads steadily instead of flickering with every chunk.
 */
function useRate(transfer: TransferView): { rate: number; etaSeconds: number | null } {
  const ref = useRef<RateState>({ at: 0, bytes: transfer.transferred, rate: 0 });
  const s = ref.current;
  const now = performance.now();

  if (transfer.status !== "active") {
    s.at = 0;
    s.rate = 0;
    s.bytes = transfer.transferred;
    return { rate: 0, etaSeconds: null };
  }

  if (s.at === 0) {
    s.at = now;
    s.bytes = transfer.transferred;
    return { rate: 0, etaSeconds: null };
  }

  const dt = (now - s.at) / 1000;
  if (dt >= 0.4) {
    const instant = Math.max(0, transfer.transferred - s.bytes) / dt;
    s.rate = s.rate === 0 ? instant : s.rate * 0.7 + instant * 0.3;
    s.at = now;
    s.bytes = transfer.transferred;
  }

  const remaining = transfer.size - transfer.transferred;
  const etaSeconds = s.rate > 1 ? remaining / s.rate : null;
  return { rate: s.rate, etaSeconds };
}

function formatEta(seconds: number): string {
  const clamped = Math.max(0, Math.round(seconds));
  const m = Math.floor(clamped / 60);
  const sec = clamped % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

/** "267/418 MB" — one unit, so the line stays short. */
function formatPair(done: number, total: number): string {
  const totalText = formatBytes(total);
  const unit = totalText.split(" ")[1] ?? "";
  const div = unit === "GB" ? 1e9 : unit === "MB" ? 1e6 : unit === "KB" || unit === "kB" ? 1e3 : 1;
  const a = done / div;
  const b = total / div;
  const fmt = (n: number) => (n >= 100 || div === 1 ? Math.round(n).toString() : n.toFixed(1));
  return `${fmt(a)}/${fmt(b)} ${unit}`.trim();
}

export function TransferRow({
  transfer,
  client,
  i18n,
  peerName = null,
}: {
  transfer: TransferView;
  client: GSendClient;
  i18n: Translator;
  peerName?: string | null;
}) {
  const { t } = i18n;
  const { rate, etaSeconds } = useRate(transfer);

  const pct = transfer.size > 0 ? Math.min(100, (transfer.transferred / transfer.size) * 100) : 0;
  const active = transfer.status === "active" || transfer.status === "pending";
  const moving = transfer.status === "active";
  const stopped = transfer.status === "cancelled" || transfer.status === "error";
  const done = transfer.status === "done";
  const isSend = transfer.direction === "send";

  const dirLabel = isSend
    ? `↑ ${t("transfer.dirSend")}`
    : `↓ ${peerName ? t("transfer.dirReceiveFrom", { name: peerName }) : t("transfer.dirReceive")}`;

  const problem = transfer.problem
    ? t(`cancel.${transfer.problem.code}`, {
        limit:
          transfer.problem.limit !== undefined
            ? formatBytes(transfer.problem.limit * 1024 * 1024)
            : "0 MB",
      })
    : null;

  const live = moving && rate > 1;
  const statusText = done
    ? isSend
      ? t("row.sent")
      : transfer.downloaded
        ? t("row.saved")
        : t("row.received")
    : stopped
      ? (problem ?? t("row.cancelled"))
      : transfer.status === "paused"
        ? t("row.paused")
        : transfer.status === "pending"
          ? t("row.pending")
          : null;
  const meta = [
    statusText ?? formatPair(transfer.transferred, transfer.size),
    done ? formatBytes(transfer.size) : null,
    live ? `${formatBytes(rate)}/s` : null,
    live && etaSeconds !== null ? t("row.left", { time: formatEta(etaSeconds) }) : null,
  ].filter(Boolean);

  const showBar = active || transfer.status === "paused";
  const barClass = stopped ? "pbar pbar--dim" : "pbar";
  const rowClass = [
    "trow",
    "transfer",
    isSend ? "trow--send" : "trow--receive",
    moving ? "trow--live" : "",
    stopped ? "trow--dim" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <li className={rowClass}>
      <span className="trow__dir">
        <span className={isSend ? "dir-badge dir-badge--send" : "dir-badge dir-badge--receive"} title={dirLabel}>
          {dirLabel}
        </span>
      </span>

      <div className="trow__main">
        <div className="trow__line">
          <span className="transfer__name" title={transfer.name}>
            {transfer.name}
          </span>
          {moving && (
            <span className="live-tag">
              <span className="live-tag__dot" aria-hidden="true" />
              {t(isSend ? "transfer.liveSending" : "transfer.liveReceiving")}
            </span>
          )}
          <span className="transfer__meta">
            {meta.join(" · ")}
          </span>
        </div>

        {showBar && (
          <div className="transfer__bar">
            <span
              className={barClass}
              role="progressbar"
              aria-label={transfer.name}
              aria-valuenow={Math.round(pct)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span className="pbar__fill" style={{ width: `${pct}%` }} />
              {moving && transfer.transferred > 0 && (
                <img className="pbar__pig brand-only" src="/img/fly.webp" alt="" width={42} height={23} style={{ left: `${pct}%` }} />
              )}
            </span>
            <span className="transfer__pct">{Math.floor(pct)}%</span>
          </div>
        )}
      </div>

      <div className="trow__tools">
        {transfer.previewUrl && (
          <span className="transfer__thumb">
            <img src={transfer.previewUrl} alt="" loading="lazy" />
          </span>
        )}
        {done && transfer.savedAs && (
          <span className="transfer__saved" title={transfer.savedAs}>
            {t("row.savedTo", { name: transfer.savedAs })}
          </span>
        )}
        {done && transfer.downloadUrl && !transfer.savedAs && (
          <a
            className={transfer.downloaded ? "btn btn--ghost btn--small" : "btn btn--small"}
            href={transfer.downloadUrl}
            download={transfer.name}
            onClick={() => client.markSaved(transfer.id)}
          >
            {t("transfer.save")}
          </a>
        )}
        {active && (
          <button type="button" className="btn btn--ghost btn--small" onClick={() => client.cancelTransfer(transfer.id)}>
            {t("transfer.cancel")}
          </button>
        )}
      </div>

      <span className="trow__order">
        #{transfer.seq} · {formatClock(transfer.startedAt)}
      </span>
    </li>
  );
}
