import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { DAY_OF_WEEK_LABELS } from "@shared/newEnrolleeVisibility";
import type { WeeklyCourse } from "@shared/schema";

const url = "/api/admin/weekly-courses";
type Overview = {
  applied: boolean;
  unresolved: number;
  schedules: WeeklyCourse[];
  affected: Array<{
    id: string; childName: string; date: string; courseLabel: string;
    classBand: string; startTime: string; courseEndDate: string | null;
  }>;
};
type Preview = {
  migrated: number;
  unresolved: number;
  linked: number;
  groups: Array<{
    courseLabel: string; weekday: number; startTime: string; classBand: string;
    decision: string; throughDate: string; future: number; capacityLimit?: number;
    capacityCurrent?: number; overCapacityBy: number; occurrences: number; exceptions: number;
  }>;
};

const decisions: Record<string, string> = {
  weekly: "定期", "expired-weekly": "登録期間を過ぎた定期コース", single: "単発", isolated: "直近の反復なし",
  stale: "最終日から28日超・要確認", unmatched: "有効なコース情報と一致せず・要確認",
  "insufficient-history": "直近の反復が不足・要確認",
  inactive: "停止中", "closed-weekday": "休館曜日", "already-managed": "登録済み",
  invalid: "日時・クラス帯を確認", conflict: "枠の重複", "uncertain-capacity": "通常人数を判定できない",
};

function CourseRow({ course, onSave, pending }: {
  course: WeeklyCourse;
  onSave: (endDate: string | null) => void;
  pending: boolean;
}) {
  const [date, setDate] = useState(course.endDate ?? "");
  return (
    <form className="flex flex-wrap items-center justify-between gap-3 border-t py-3"
      onSubmit={event => { event.preventDefault(); onSave(date || null); }}>
      <div className="min-w-0 break-words">
        <p className="font-medium">{course.courseLabel}・{course.classBand}</p>
        <p className="text-sm text-muted-foreground">
          {DAY_OF_WEEK_LABELS[course.weekday]} {course.startTime}　定員 {course.capacityLimit}・在籍 {course.capacityCurrent}
        </p>
        <p className="text-sm">{course.endDate ? `最終開講日 ${course.endDate}` : "終了なし"}</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">最終開講日
          <Input type="date" value={date} className="mt-1 w-40" onChange={event => setDate(event.target.value)}
            data-testid={`course-end-${course.id}`} />
        </label>
        <Button type="submit" disabled={pending || date === (course.endDate ?? "")}>
          {date ? "終了日を保存" : "終了なしに戻す"}
        </Button>
      </div>
    </form>
  );
}

export function WeeklyCourses({ showSchedules }: { showSchedules: boolean }) {
  const { toast } = useToast();
  const [preview, setPreview] = useState<Preview | null>(null);
  const { data, isError } = useQuery<Overview>({
    queryKey: [url], staleTime: 0, gcTime: 0, refetchOnWindowFocus: true,
  });
  const mutation = useMutation({
    mutationFn: (action: { id: string; endDate: string | null } | "apply" | "preview") => {
      if (action === "preview") return apiRequest("GET", url + "/preview");
      if (action === "apply") return apiRequest("POST", url + "/migrate", { apply: true });
      return apiRequest("PUT", `${url}/${action.id}/end`, { endDate: action.endDate });
    },
    onSuccess: async (response, action) => {
      if (action === "preview") {
        setPreview(response);
        return;
      }
      setPreview(null);
      await Promise.all([url, "/api/admin/slots", "/api/admin/daily-lessons"].map(path =>
        queryClient.invalidateQueries({ queryKey: [path] })));
      toast({ title: action === "apply" ? `${response.migrated}件の定期コースを移行しました` : "開講期間を更新しました" });
    },
    onError: (error: Error) => toast({ title: "保存できませんでした", description: error.message, variant: "destructive" }),
  });
  const overCapacity = preview?.groups.filter(group =>
    ["weekly", "expired-weekly"].includes(group.decision) && group.overCapacityBy > 0) ?? [];
  if (isError) return <p role="alert" className="mb-4 text-destructive">定期コースと予約の確認に失敗しました。再読み込みしてください。</p>;
  if (!data) return null;
  return (
    <>
      {!showSchedules && data.affected.length > 0 && (
        <section role="alert" className="mb-5 rounded-lg border border-amber-400 bg-amber-50 p-4 text-amber-950">
          <h2 className="font-semibold">休館日・コース終了後の予約が{data.affected.length}件あります</h2>
          <p className="mt-1 text-sm">予約は保持されています。対象のご家庭にご確認ください。</p>
          <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto text-sm">
            {data.affected.map(row => (
              <li key={row.id} className="break-words">
                {row.date} {row.startTime}　{row.courseLabel}・{row.classBand}　{row.childName}
                （{row.courseEndDate && row.date > row.courseEndDate ? "終了後" : "休館日"}）
              </li>
            ))}
          </ul>
        </section>
      )}
      {showSchedules && (
        <details className="mb-5 rounded-lg border bg-card p-4">
          <summary className="cursor-pointer font-semibold">
            定期コース（{data.schedules.length}件）・終了日の設定
            {(!data.applied || data.unresolved > 0) && "・既存枠の移行"}
          </summary>
          <p className="my-2 text-sm text-muted-foreground">
            営業日の枠を約52週先まで補充します。終了日の翌日から受付と延長を止め、予約・欠席は保持します。
          </p>
          {(!data.applied || data.unresolved > 0) && (
            <div className="my-3 rounded-md bg-muted p-3">
              {data.applied && <p className="mb-2 text-sm">未判定の枠が{data.unresolved}件あります。枠を修正して再判定できます。</p>}
              <Button type="button" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate("preview")}>
                既存枠の移行対象を確認
              </Button>
              {preview && (
                <div className="mt-3 space-y-2 text-sm">
                  <p>定期コース {preview.migrated}件・対象枠 {preview.linked}件・要確認 {preview.unresolved}コース</p>
                  {overCapacity.length > 0 && (
                    <p className="font-medium text-amber-800">
                      定員超過のコースが{overCapacity.length}件あります。定員・在籍人数を引き継ぎ、空きが出るまで保護者の振替予約は満席です。
                    </p>
                  )}
                  <details>
                    <summary className="cursor-pointer">判定結果と例外（{preview.groups.length}件）</summary>
                    <ul className="mt-1 max-h-64 space-y-2 overflow-y-auto">
                      {preview.groups.map((group, index) => (
                        <li key={index} className="break-words border-t py-2">
                          {group.courseLabel}・{DAY_OF_WEEK_LABELS[group.weekday]} {group.startTime}・{group.classBand}　
                          {decisions[group.decision]}（{group.occurrences}枠・今後{group.future}枠・最終日 {group.throughDate}）
                          {["weekly", "expired-weekly"].includes(group.decision) && (
                            <p>定員 {group.capacityLimit}・在籍 {group.capacityCurrent}・個別差 {group.exceptions}枠
                              {group.overCapacityBy > 0 && <span className="font-medium text-amber-800">（定員超過 {group.overCapacityBy}名）</span>}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                  <Button type="button" disabled={mutation.isPending} onClick={() => mutation.mutate("apply")}>
                    対象の定期コースを一括移行
                  </Button>
                </div>
              )}
            </div>
          )}
          {data.schedules.map(course => (
            <CourseRow key={course.id + course.endDate} course={course} pending={mutation.isPending}
              onSave={endDate => mutation.mutate({ id: course.id, endDate })} />
          ))}
        </details>
      )}
    </>
  );
}
