import { useEffect, useState } from "react";
import type { NearbyLabel } from "../../shared/protocol";
import type { GSendClient, Snapshot } from "../core/client";
import { useI18n, type Language } from "../i18n";

const COLORS_EN = [
  "Red",
  "Blue",
  "Green",
  "Gold",
  "Coral",
  "Teal",
  "Plum",
  "Amber",
  "Mint",
  "Silver",
  "Indigo",
  "Peach",
] as const;

const COLORS_ZH = [
  "紅色",
  "藍色",
  "綠色",
  "金色",
  "珊瑚",
  "青色",
  "紫色",
  "琥珀",
  "薄荷",
  "銀色",
  "靛藍",
  "蜜桃",
] as const;

const ANIMALS: ReadonlyArray<{ emoji: string; en: string; zh: string }> = [
  { emoji: "🦊", en: "Fox", zh: "狐狸" },
  { emoji: "🦉", en: "Owl", zh: "貓頭鷹" },
  { emoji: "🐼", en: "Panda", zh: "熊貓" },
  { emoji: "🐧", en: "Penguin", zh: "企鵝" },
  { emoji: "🐰", en: "Rabbit", zh: "兔子" },
  { emoji: "🐻", en: "Bear", zh: "小熊" },
  { emoji: "🐨", en: "Koala", zh: "樹熊" },
  { emoji: "🦁", en: "Lion", zh: "獅子" },
  { emoji: "🐯", en: "Tiger", zh: "老虎" },
  { emoji: "🐸", en: "Frog", zh: "青蛙" },
  { emoji: "🐙", en: "Octopus", zh: "八爪魚" },
  { emoji: "🐳", en: "Whale", zh: "鯨魚" },
  { emoji: "🐝", en: "Bee", zh: "蜜蜂" },
  { emoji: "🦋", en: "Butterfly", zh: "蝴蝶" },
  { emoji: "🐢", en: "Turtle", zh: "烏龜" },
  { emoji: "🦔", en: "Hedgehog", zh: "刺蝟" },
];

export function formatNearbyLabel(label: NearbyLabel, language: Language): string {
  const colorIdx = ((label.color % COLORS_EN.length) + COLORS_EN.length) % COLORS_EN.length;
  const animalIdx = ((label.animal % ANIMALS.length) + ANIMALS.length) % ANIMALS.length;
  const animal = ANIMALS[animalIdx];
  return language === "zh"
    ? `${animal.emoji} ${COLORS_ZH[colorIdx]}${animal.zh}`
    : `${animal.emoji} ${COLORS_EN[colorIdx]} ${animal.en}`;
}

interface ChipsProps {
  client: GSendClient;
  state: Snapshot;
  files: File[];
  text: string;
}

/**
 * Foreground home screens sharing the same public network (docs/nearby-discovery.md).
 * Clicking a peer creates a normal 4-digit code session and delivers that code to them.
 */
export function NearbyChips({ client, state, files, text }: ChipsProps) {
  const { t, language } = useI18n();
  const { nearby } = state;
  const staged = files.length > 0 || text.trim().length > 0;

  return (
    <div className="devices nearby">
      <div className="devices__head">
        <h3>{t("nearby.title")}</h3>
        {nearby.self && (
          <span className="devices__sub">
            {t("nearby.selfLabel", { name: formatNearbyLabel(nearby.self, language) })}
          </span>
        )}
        <button
          type="button"
          className="btn btn--text"
          onClick={() => client.setNearbyEnabled(!nearby.enabled)}
        >
          {t(nearby.enabled ? "nearby.turnOff" : "nearby.turnOn")}
        </button>
      </div>

      {!nearby.enabled ? (
        <p className="devices__none">{t("nearby.offNote")}</p>
      ) : nearby.idleExpired ? (
        <p className="devices__none">
          {t("nearby.idleNote")}{" "}
          <button type="button" className="btn btn--text" onClick={() => client.resumeNearby()}>
            {t("nearby.resume")}
          </button>
        </p>
      ) : nearby.crowded ? (
        <p className="devices__none">{t("nearby.crowded")}</p>
      ) : nearby.peers.length === 0 ? (
        <p className="devices__none">{t("nearby.empty")}</p>
      ) : (
        <div className="chips">
          {nearby.peers.map((peer) => {
            const name = formatNearbyLabel(peer.label, language);
            const action = staged ? t("devices.sendTo", { name }) : t("devices.connectTo", { name });
            return (
              <button
                key={peer.id}
                type="button"
                className="chip chip--nearby"
                title={action}
                aria-label={action}
                onClick={() => client.sendToNearby(peer, files, text)}
              >
                <span className="chip__name">{name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Incoming nearby invite banner: never auto-joins; shows the 4-digit code to compare. */
export function NearbyPrompt({ client, state }: { client: GSendClient; state: Snapshot }) {
  const { t, language } = useI18n();
  const offer = state.nearby.offer;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!offer) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [offer]);

  if (!offer) return null;
  const left = Math.max(0, Math.ceil((offer.expiresAt - now) / 1000));
  if (left <= 0) return null;

  const senderName = formatNearbyLabel(offer.label, language);

  return (
    <div className="sheet nearby-prompt" role="alert">
      <div className="nearby-prompt__body">
        <p className="nearby-prompt__title">
          {t("nearby.promptTitle", { name: senderName })}
        </p>
        <p className="nearby-prompt__code">
          {t("nearby.promptCode", { code: offer.code, seconds: left })}
        </p>
      </div>
      <div className="nearby-prompt__actions">
        <button type="button" className="btn btn--small" onClick={() => client.acceptNearbyOffer()}>
          {t("nearby.accept")}
        </button>
        <button type="button" className="btn btn--ghost btn--small" onClick={() => client.declineNearbyOffer()}>
          {t("nearby.decline")}
        </button>
      </div>
    </div>
  );
}
