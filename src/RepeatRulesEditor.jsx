// ⚙ の「繰り返しの予定」。カレンダーと 7days に出る「↺ 名前」を、足す・直す・消す。
//
// 決まりの中身（説明文・入力欄との行き来・確かめ）は lib/repeat-rules.js にある。
// ここは一覧と入力欄だけ。保存と削除は親（App）に任せ、押したらすぐ画面を閉じる
// （送れなかったときは親が元に戻して知らせる）。
import { useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import {
  WEEKDAY_LABELS, REPEAT_KINDS, NTH_LABELS,
  repeatKey, repeatInfoFromKey, describeRule, formFromRule, ruleFromForm, checkRepeatForm,
} from "./lib/repeat-rules";

const NEW = "\u0000new"; // 「足す」の入力欄を開いている印（実際のキーとぶつからない値）

const fieldClass = "w-full rounded border border-white/10 bg-black/25 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-accent-400/40";
const labelClass = "mb-1 text-[10px] text-neutral-500";

export default function RepeatRulesEditor({ rules, colors, toneFor, todayKey, onSave, onDelete }) {
  // editing: いま開いている入力欄のキー（NEW なら新しく足す）。form はその中身。
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(null); // 「消しますか？」を出している行

  const colorOrder = new Map((colors || []).map((c, i) => [c.key, i]));
  const entries = Object.entries(rules || {})
    .map(([key, rule]) => ({ key, rule, ...repeatInfoFromKey(key) }))
    .sort((a, b) => (colorOrder.get(a.colorKey) ?? 999) - (colorOrder.get(b.colorKey) ?? 999)
      || a.name.localeCompare(b.name, "ja"));

  function open(key) {
    setConfirming(null);
    setError("");
    setEditing(key);
    setForm(key === NEW
      ? formFromRule(null, null, { todayKey, colorKey: colors?.[0]?.key || "" })
      : formFromRule(key, rules[key], { todayKey }));
  }
  function close() {
    setEditing(null);
    setForm(null);
    setError("");
  }
  function patch(part) {
    setForm((f) => ({ ...f, ...part }));
    setError("");
  }
  function submit(e) {
    e?.preventDefault();
    const originalKey = editing === NEW ? null : editing;
    const problem = checkRepeatForm(form, rules, originalKey);
    if (problem) { setError(problem); return; }
    const key = repeatKey(form.colorKey, form.name.trim());
    onSave(originalKey, key, ruleFromForm(form, originalKey ? rules[originalKey] : {}, { todayKey }));
    close();
  }

  const usesDay = form && ["weekly", "biweekly", "monthlyNthWeekday"].includes(form.kind);

  const formView = form && (
    <form
      data-repeat-form
      onSubmit={submit}
      className="mb-1 rounded border border-accent-400/25 bg-black/20 p-2"
    >
      <div className={labelClass}>名前</div>
      <input
        data-repeat-name
        aria-label="繰り返しの予定の名前"
        value={form.name}
        onChange={(e) => patch({ name: e.target.value })}
        placeholder="例: 定例ミーティング"
        autoFocus
        className={`${fieldClass} mb-2`}
      />

      <div className={labelClass}>色</div>
      <div className="mb-2 flex flex-wrap gap-1">
        {(colors || []).map((c) => (
          <button
            key={c.key}
            type="button"
            data-repeat-color={c.key}
            aria-pressed={form.colorKey === c.key}
            aria-label={`色: ${c.label || c.key}`}
            onClick={() => patch({ colorKey: c.key })}
            className={`max-w-full truncate rounded border px-1.5 py-1 text-[10px] font-semibold ${toneFor(c.key).tag} ${form.colorKey === c.key ? "ring-2 ring-white/60" : "opacity-50 hover:opacity-100"}`}
          >
            {c.label || c.key}
          </button>
        ))}
      </div>

      <div className={labelClass}>いつ</div>
      <select
        data-repeat-kind
        aria-label="繰り返し方"
        value={form.kind}
        onChange={(e) => patch({ kind: e.target.value })}
        className={`${fieldClass} mb-1.5`}
      >
        {REPEAT_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
      </select>

      {form.kind === "monthlyNthWeekday" && (
        <select
          data-repeat-week
          aria-label="第何週か"
          value={form.week}
          onChange={(e) => patch({ week: Number(e.target.value) })}
          className={`${fieldClass} mb-1.5`}
        >
          {NTH_LABELS.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}
        </select>
      )}

      {usesDay && (
        <div className="mb-1.5 grid grid-cols-7 gap-0.5">
          {WEEKDAY_LABELS.map((label, day) => (
            <button
              key={day}
              type="button"
              data-repeat-day={day}
              aria-pressed={form.day === day}
              aria-label={`${label}曜日`}
              onClick={() => patch({ day })}
              className={`rounded border py-1 text-[11px] transition ${form.day === day
                ? "border-accent-400/40 bg-accent-400/15 text-accent-100"
                : "border-white/10 bg-white/[0.03] text-neutral-400 hover:bg-white/[0.07]"}`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {form.kind === "monthlyDate" && (
        <div className="mb-1.5 flex items-center gap-1.5 text-xs text-neutral-400">
          <input
            data-repeat-date
            aria-label="毎月の日付"
            type="number"
            min="1"
            max="31"
            inputMode="numeric"
            value={form.date}
            onChange={(e) => patch({ date: e.target.value === "" ? "" : Number(e.target.value) })}
            className={`${fieldClass} w-16`}
          />
          日
          <span className="text-[10px] text-neutral-600">（その日が無い月は出ません）</span>
        </div>
      )}

      <div className={`${labelClass} mt-2`}>{form.kind === "biweekly" ? "期間" : "期間（空なら、ずっと）"}</div>
      {[
        ["start", form.kind === "biweekly" ? "数え始め" : "始まり"],
        ["end", "終わり"],
      ].map(([field, label]) => (
        <label key={field} className="mb-1 flex items-center gap-1.5 text-[11px] text-neutral-400">
          <span className="w-12 shrink-0">{label}</span>
          <input
            data-repeat-start={field === "start" ? "" : undefined}
            data-repeat-end={field === "end" ? "" : undefined}
            type="date"
            value={form[field]}
            onChange={(e) => patch({ [field]: e.target.value })}
            className={`${fieldClass} min-w-0 flex-1 [color-scheme:dark]`}
          />
        </label>
      ))}
      {form.kind === "biweekly" && (
        <div className="text-[10px] leading-relaxed text-neutral-600">
          数え始めの週から1週おきに出ます。空なら今日から数えます。
        </div>
      )}

      {error && <div data-repeat-error role="alert" className="mt-2 text-[11px] text-rose-300">{error}</div>}

      <div className="mt-2 flex gap-1.5">
        <button
          type="submit"
          data-repeat-save
          className="flex-1 rounded border border-accent-400/30 bg-accent-400/15 px-2 py-1.5 text-xs text-accent-100 hover:bg-accent-400/25"
        >
          保存
        </button>
        <button
          type="button"
          onClick={close}
          className="rounded border border-white/10 bg-white/[0.03] px-2 py-1.5 text-xs text-neutral-400 hover:bg-white/[0.07]"
        >
          やめる
        </button>
      </div>
    </form>
  );

  return (
    <div data-repeat-editor>
      <div className="mb-1 text-[10px] leading-relaxed text-neutral-600">
        カレンダーと 7days に「↺ 名前」で出ます。
      </div>

      {entries.length === 0 && editing !== NEW && (
        <div className="mb-1 text-[11px] text-neutral-600">まだありません。</div>
      )}

      {entries.map(({ key, rule, colorKey, name }) => (
        editing === key ? <div key={key}>{formView}</div> : (
          <div
            key={key}
            data-repeat-rule={name}
            className="mb-1 rounded border border-white/5 bg-black/15 px-2 py-1.5"
          >
            <div className="flex items-center gap-1.5">
              <span className={`h-2 w-2 shrink-0 rounded-full bg-current ${toneFor(colorKey).accent}`} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs text-neutral-200">{name || colorKey}</div>
                <div data-repeat-when className="truncate text-[10px] text-neutral-500">{describeRule(rule)}</div>
              </div>
              <button
                type="button"
                title="直す"
                aria-label={`${name} を直す`}
                onClick={() => open(key)}
                className="shrink-0 rounded p-1 text-neutral-500 hover:bg-white/10 hover:text-neutral-200"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="消す"
                aria-label={`${name} を消す`}
                onClick={() => setConfirming(confirming === key ? null : key)}
                className="shrink-0 rounded p-1 text-neutral-500 hover:bg-white/10 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {confirming === key && (
              <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-neutral-400">
                <span className="flex-1">この予定を消しますか？</span>
                <button
                  type="button"
                  data-repeat-delete-confirm
                  onClick={() => { setConfirming(null); onDelete(key); }}
                  className="rounded border border-rose-400/30 bg-rose-500/15 px-2 py-1 text-rose-200 hover:bg-rose-500/25"
                >
                  消す
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(null)}
                  className="rounded border border-white/10 bg-white/[0.03] px-2 py-1 hover:bg-white/[0.07]"
                >
                  やめる
                </button>
              </div>
            )}
          </div>
        )
      ))}

      {editing === NEW ? formView : (
        <button
          type="button"
          data-repeat-add
          onClick={() => open(NEW)}
          className="flex w-full items-center gap-1 rounded border border-dashed border-white/15 px-2 py-1.5 text-left text-xs text-neutral-400 hover:bg-white/[0.05] hover:text-neutral-200"
        >
          <Plus className="h-3.5 w-3.5" />
          繰り返しの予定を足す
        </button>
      )}
    </div>
  );
}
