import { useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import { ja } from "date-fns/locale";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { sanitizeConfirmCodeInput, isValidConfirmCode } from "@shared/confirmCode";
import type { BatchBooking, SlotSearchResult } from "@shared/schema";

export type BookingChild = {
  absenceId: string;
  resumeToken: string;
  confirmCode: string;
  childName: string;
  declaredClassBand: "初級" | "中級" | "上級";
  makeupDeadline: string;
  absentDateISO: string;
};

type BookingResult = {
  requestId: string;
  absenceId: string;
  classBand: string;
  date: string;
  startTime: string;
};

type Props = {
  initial: BookingChild[];
  onSingle: (child: BookingChild) => void;
};

function dateLabel(date: string) {
  return format(parseISO(date), "M月d日(E)", { locale: ja });
}

function slotLabel(slot: { date: string; startTime: string }) {
  return `${dateLabel(slot.date)} ${slot.startTime}`;
}

function slotTimeKey(slot: SlotSearchResult) {
  const time = slot.startTime.length === 5 ? `${slot.startTime}:00` : slot.startTime;
  return `${slot.date} ${time}`;
}

function commonSlots(lists: SlotSearchResult[][]) {
  const common = new Map<string, SlotSearchResult[]>();
  for (const first of lists[0] ?? []) {
    const group = [first];
    for (const list of lists.slice(1)) {
      const match = list.find(slot => slotTimeKey(slot) === slotTimeKey(first));
      if (match) group.push(match);
    }
    if (group.length === lists.length && group.every(slot =>
      group.filter(other => other.slotId === slot.slotId).length <= slot.remainingSlots
    )) common.set(slotTimeKey(first), group);
  }
  return Array.from(common.values());
}

function ConfirmedBookings({ children, results }: { children: BookingChild[]; results: BookingResult[] }) {
  const [cancelled, setCancelled] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function cancel(child: BookingChild, result: BookingResult) {
    if (busy || !window.confirm(`${child.childName}さんの${slotLabel(result)}の振替予約をキャンセルしますか？`)) return;
    setBusy(true);
    setMessage("");
    try {
      await apiRequest("POST", `/api/cancel-request/${result.requestId}`, { confirmCode: child.confirmCode });
      setCancelled(previous => [...previous, child.absenceId]);
      queryClient.invalidateQueries({ queryKey: ["/api/search-slots"] });
    } catch {
      setMessage(`${child.childName}さんのキャンセル結果を「予約確認」でご確認ください。`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="border-2">
      <CardHeader><h2 className="text-xl font-bold">振替予約が成立しました</h2></CardHeader>
      <CardContent className="space-y-4">
        {children.map((child, index) => {
          const result = results[index];
          return (
            <div className="rounded-lg border p-3 space-y-2" key={child.absenceId}>
              <p className="font-semibold break-words">{child.childName}さん</p>
              <p>{slotLabel(result)} ／ {result.classBand}</p>
              <p className="text-sm">確認コード <strong className="font-mono tracking-widest">{child.confirmCode}</strong></p>
              {cancelled.includes(child.absenceId)
                ? <p className="text-sm">キャンセル済み</p>
                : <Button variant="outline" disabled={busy} onClick={() => cancel(child, result)}>この子の振替をキャンセル</Button>}
            </div>
          );
        })}
        {message && <p role="alert" className="text-destructive">{message}</p>}
        <a className="underline text-primary" href="/status">予約確認へ</a>
      </CardContent>
    </Card>
  );
}

export function SiblingBooking({ initial, onSingle }: Props) {
  const [known, setKnown] = useState(initial);
  const [selected, setSelected] = useState(initial);
  const [choices, setChoices] = useState<Record<string, SlotSearchResult>>({});
  const [code, setCode] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const [day, setDay] = useState<Date>();
  const [error, setError] = useState("");
  const [results, setResults] = useState<BookingResult[]>();
  const [uncertain, setUncertain] = useState<BatchBooking>();
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const queries = useQueries({
    queries: selected.map(child => ({
      queryKey: ["/api/search-slots", child.absenceId, child.declaredClassBand, child.absentDateISO],
      queryFn: (): Promise<SlotSearchResult[]> => apiRequest("POST", "/api/search-slots", {
        childName: child.childName, declaredClassBand: child.declaredClassBand, absentDateISO: child.absentDateISO,
      }),
      enabled: selected.length >= 2 && !results,
      retry: false,
    })),
  });
  const lists = queries.map(query => query.data ?? []);
  const loading = queries.some(query => query.isFetching);
  const failed = queries.some(query => query.isError);
  const common = commonSlots(lists);
  const dates = new Set(common.map(group => group[0].date));
  const activeDate = day && dates.has(format(day, "yyyy-MM-dd")) ? format(day, "yyyy-MM-dd") : common[0]?.[0].date;
  const full = selected.length >= 5;
  const locked = busy || !!uncertain || adding;
  const available = (slot: SlotSearchResult, index: number) => slot.remainingSlots - selected.filter((child, i) =>
    i !== index && choices[child.absenceId]?.slotId === slot.slotId
  ).length;
  const ready = selected.length >= 2 && !loading && !failed && selected.every((child, index) =>
    lists[index].some(slot => slot.slotId === choices[child.absenceId]?.slotId && available(slot, index) > 0)
  );

  function toggle(child: BookingChild) {
    setError("");
    setAddError("");
    setDay(undefined);
    if (selected.includes(child)) setSelected(selected.filter(item => item !== child));
    else if (!full) setSelected([...selected, child]);
  }

  async function addChild() {
    if (locked || full) return;
    if (!isValidConfirmCode(code)) return setAddError("確認コードを6文字で入力してください。");
    if (selected.some(child => child.confirmCode === code)) return setAddError("この欠席はすでに選択中です。");
    const remembered = known.find(child => child.confirmCode === code);
    if (remembered) {
      toggle(remembered);
      setCode("");
      return;
    }
    setAdding(true);
    setAddError("");
    try {
      const child: BookingChild = { ...await apiRequest("POST", "/api/book-batch/add", { confirmCode: code }), confirmCode: code };
      if (known.some(item => item.absenceId === child.absenceId)) return setAddError("この欠席はすでに登録されています。");
      setKnown([...known, child]);
      toggle(child);
      setCode("");
    } catch (err: any) {
      setAddError(err.status === 429 ? "照合回数の上限に達しました。しばらく待ってから再試行してください。"
        : err.status === 400 ? err.message : "確認コードを照合できませんでした。通信状況を確認して再試行してください。");
    } finally {
      setAdding(false);
    }
  }

  async function submit(checkOnly = false) {
    if (submitting.current || (!uncertain && !ready)) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    const payload = uncertain ?? {
      attemptId: crypto.randomUUID(),
      items: selected.map(({ absenceId, resumeToken }) => ({ absenceId, resumeToken, toSlotId: choices[absenceId].slotId })),
    };
    async function checkResult() {
      const result = await apiRequest("POST", "/api/book-batch/result", payload);
      return result.status === "確定" ? result.bookings : undefined;
    }
    try {
      let confirmed: BookingResult[] | undefined;
      try {
        if (checkOnly) confirmed = await checkResult();
        else {
          const response = await apiRequest("POST", "/api/book-batch", payload);
          if (response?.status === "確定") confirmed = response.bookings;
        }
      } catch (err: any) {
        if (err.code === "BOOK_REPLAY_CHANGED" || (uncertain && err.status === 403)) {
          setChanged(true);
          return;
        }
        if (!checkOnly && !uncertain && !err.code && [400, 403].includes(err.status)) {
          setError(err.message || "予約内容を確認してください。");
          return;
        }
        if (!checkOnly && err.code && typeof err.rowIndex === "number" && selected[err.rowIndex]) {
          const child = selected[err.rowIndex];
          const slot = choices[child.absenceId];
          const affected = err.code === "BOOK_SLOT_FULL" ? selected.filter(item => choices[item.absenceId].slotId === slot.slotId) : [child];
          setError(`${affected.map(item => item.childName).join("・")}さん（${slotLabel(slot)} ／ ${slot.classBand}）${err.message}`);
          setUncertain(undefined);
          queries.forEach(query => query.refetch());
          return;
        }
        if (!checkOnly) confirmed = await checkResult();
      }
      if (confirmed?.length === selected.length && confirmed.every((item, i) => item.absenceId === selected[i].absenceId)) {
        setResults(confirmed);
        queryClient.invalidateQueries({ queryKey: ["/api/search-slots"] });
      } else {
        setUncertain(payload);
      }
    } catch (err: any) {
      if (err.code === "BOOK_REPLAY_CHANGED" || err.status === 403) setChanged(true);
      else setUncertain(payload);
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  if (results) return <ConfirmedBookings children={selected} results={results} />;
  if (changed) return (
    <Card className="border-2">
      <CardContent className="p-4 space-y-3">
        <p role="alert">現在の予約状況を確認してください。</p>
        {selected.map(child => <p key={child.absenceId} className="break-words">{child.childName}さん ／ 確認コード {child.confirmCode}</p>)}
        <a className="underline text-primary" href="/status">予約確認へ</a>
      </CardContent>
    </Card>
  );
  return (
    <section className="space-y-6 pb-12">
      <Card className="border-2">
        <CardHeader className="p-4">
          <h2 className="text-xl font-semibold">きょうだいまとめて振替</h2>
          <p className="text-sm font-medium" aria-live="polite">選択中 {selected.length}人／5人</p>
        </CardHeader>
        <CardContent className="space-y-3 p-4 pt-0">
          {known.map(child => (
            <div key={child.absenceId} className="flex gap-2 items-center justify-between rounded-md border p-3">
              <div className="min-w-0 break-words">
                <p className="font-medium">{child.childName}</p>
                <p className="text-sm text-muted-foreground">欠席 {dateLabel(child.absentDateISO)} ／ {child.declaredClassBand}</p>
              </div>
              <Button size="sm" variant="outline" disabled={locked || (selected.includes(child) ? selected.length === 1 : full)}
                onClick={() => toggle(child)}>{selected.includes(child) ? "外す" : "追加"}</Button>
            </div>
          ))}
          <form className="space-y-2" onSubmit={event => { event.preventDefault(); void addChild(); }}>
            <label htmlFor="sibling-code" className="text-sm font-medium">きょうだいの確認コード（6文字）</label>
            <div className="flex gap-2">
              <Input id="sibling-code" autoComplete="off" value={code} disabled={full || locked}
                onChange={event => { setCode(sanitizeConfirmCodeInput(event.target.value)); setAddError(""); }} />
              <Button type="submit" disabled={full || locked}>{adding ? "照合中…" : "きょうだいを追加"}</Button>
            </div>
            {addError && <p role="alert" className="text-sm text-destructive">{addError}</p>}
          </form>
          {selected.length === 1 && <Button variant="outline" className="w-full" disabled={locked} onClick={() => onSingle(selected[0])}>1人分の振替へ戻る</Button>}
        </CardContent>
      </Card>
      {selected.length >= 2 && (
        <Card className="border-2">
          <CardHeader className="p-4"><h2 className="text-lg font-semibold">全員が通える日時</h2></CardHeader>
          <CardContent className="p-4 pt-0 space-y-3">
            {loading ? <p>振替枠を確認中…</p> : failed ? (
              <Button variant="outline" onClick={() => queries.forEach(query => query.refetch())}>枠の読み込みに失敗しました。再読み込み</Button>
            ) : !common.length ? <p>共通の日時がありません。子どもごとに選んでください。</p> : (
              <>
                <Calendar className="flex justify-center p-0" mode="single" defaultMonth={parseISO(activeDate)}
                  selected={parseISO(activeDate)} onSelect={setDay} disabled={date => !dates.has(format(date, "yyyy-MM-dd"))} />
                <div className="flex flex-wrap gap-2">
                  {common.filter(group => group[0].date === activeDate).map(group => (
                    <Button key={group[0].slotId} variant="outline" disabled={locked} onClick={() => {
                      setChoices(Object.fromEntries(selected.map((child, i) => [child.absenceId, group[i]])));
                      setError("");
                    }}>{slotLabel(group[0])}を全員に選ぶ</Button>
                  ))}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
      {selected.length >= 2 && (
        <Card className="border-2">
          <CardHeader className="p-4">
            <h2 className="text-lg font-semibold">子どもごとに選ぶ</h2>
            <p className="text-sm text-muted-foreground">残り席数は、ほかの子が選んだ分を引いた数です。</p>
          </CardHeader>
          <CardContent className="space-y-4 p-4 pt-0">
            {selected.map((child, i) => {
              const choice = choices[child.absenceId];
              const current = lists[i].find(slot => slot.slotId === choice?.slotId);
              return (
                <div key={child.absenceId} className="space-y-2 rounded-lg border p-3">
                  <label htmlFor={`slot-${child.absenceId}`} className="block font-medium break-words">{child.childName} ／ {child.declaredClassBand}</label>
                  <p className="text-sm text-muted-foreground">欠席 {dateLabel(child.absentDateISO)}</p>
                  <select id={`slot-${child.absenceId}`} className="w-full rounded-md border bg-background p-2 text-base"
                    value={choice?.slotId ?? ""} disabled={locked || failed || loading} onChange={event => {
                      const slot = lists[i].find(item => item.slotId === event.target.value);
                      const updated = { ...choices };
                      if (slot) updated[child.absenceId] = slot;
                      else delete updated[child.absenceId];
                      setChoices(updated);
                      setError("");
                    }}>
                    <option value="">振替日時を選択</option>
                    {choice && !current && <option value={choice.slotId} disabled>{slotLabel(choice)}（受付終了）</option>}
                    {lists[i].map(slot => (
                      <option key={slot.slotId} value={slot.slotId} disabled={available(slot, i) <= 0}>
                        {slotLabel(slot)}（{available(slot, i) > 0 ? `残り${available(slot, i)}席` : "空き不足"}）
                      </option>
                    ))}
                  </select>
                  {choice && !loading && !failed && (!current || available(current, i) <= 0) && (
                    <p className="text-sm text-destructive">この日時は選択できません。別の日時を選んでください。</p>
                  )}
                </div>
              );
            })}
            {error && <p role="alert" className="text-sm text-destructive break-words">{error}</p>}
            {uncertain ? (
              <div className="space-y-2">
                <p role="alert">予約結果を確認できませんでした。結果を再確認するか、同じ内容で再送してください。</p>
                <Button disabled={busy} onClick={() => submit(true)}>結果を再確認</Button>
                <Button variant="outline" disabled={busy} onClick={() => submit()}>同じ内容で再送</Button>
              </div>
            ) : (
              <Button className="w-full" disabled={!ready || locked} onClick={() => submit()}>
                {busy ? "予約を確認中…" : `${selected.length}人分をまとめて予約する`}
              </Button>
            )}
          </CardContent>
        </Card>
      )}
    </section>
  );
}
