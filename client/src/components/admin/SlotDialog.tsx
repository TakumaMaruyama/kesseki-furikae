import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { ja } from "date-fns/locale";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DEFAULT_RECURRING_SLOT_WEEKS, MAX_RECURRING_SLOT_WEEKS, type ClassSlotWithTrialParticipantCount, type Course } from "@shared/schema";
import { addJstDays, formatJstDate, parseJstDate } from "@shared/jst";
import { getMakeupCapacityLimit } from "@shared/capacity";

export type SlotDialogProps = {
    slot: ClassSlotWithTrialParticipantCount | null;
    initialDate?: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSave: (data: any) => void;
};

export function SlotDialog({ slot, initialDate, open, onOpenChange, onSave }: SlotDialogProps) {
    const [classBandCapacities, setClassBandCapacities] = useState<Record<string, any>>({});
    const [edited, setEdited] = useState({ capacityLimit: false, capacityCurrent: false });
    const { data: courses = [] } = useQuery<Course[]>({
        queryKey: ["/api/admin/courses"],
    });

    const form = useForm({
        resolver: zodResolver(
            z.object({
                courseId: z.string().optional(),
                date: z.string().min(1, "日付を選択してください"),
                startTime: z.string().min(1, "開始時刻を入力してください"),
                courseLabel: z.string().min(1, "コース名を入力してください"),
                classBands: z.array(z.enum(["初級", "中級", "上級"])).min(1, "少なくとも1つのクラス帯を選択してください"),
                mode: z.enum(["ongoing", "period", "single"]),
                recurringWeeks: z.number().min(1).max(MAX_RECURRING_SLOT_WEEKS).optional(),
                applyToFuture: z.boolean().optional(),
            })
        ),
        defaultValues: slot
            ? {
                courseId: "",
                date: formatJstDate(slot.date),
                startTime: slot.startTime.slice(0, 5),
                courseLabel: slot.courseLabel,
                classBands: [slot.classBand],
                mode: "ongoing",
                recurringWeeks: DEFAULT_RECURRING_SLOT_WEEKS,
                applyToFuture: false,
            }
            : {
                courseId: "",
                date: initialDate ?? "",
                startTime: "10:00",
                courseLabel: "",
                classBands: [],
                mode: "ongoing",
                recurringWeeks: DEFAULT_RECURRING_SLOT_WEEKS,
                applyToFuture: false,
            },
    });

    const handleCourseSelect = (courseId: string) => {
        const selected = courses.find(c => c.id === courseId);
        if (selected) {
            form.setValue("courseId", courseId);
            form.setValue("courseLabel", selected.name);
            form.setValue("startTime", selected.startTime);
        }
    };

    // 編集時の初期値設定
    useEffect(() => {
        setEdited({ capacityLimit: false, capacityCurrent: false });
        if (slot) {
            const initialCapacities = {
                [slot.classBand]: {
                    capacityLimit: slot.capacityLimit,
                    capacityCurrent: slot.capacityCurrent,
                    trialParticipantCount: slot.trialParticipantCount,
                }
            };
            setClassBandCapacities(initialCapacities);
            form.reset({
                date: formatJstDate(slot.date),
                startTime: slot.startTime.slice(0, 5),
                courseLabel: slot.courseLabel,
                classBands: [slot.classBand],
                mode: "ongoing",
                recurringWeeks: DEFAULT_RECURRING_SLOT_WEEKS,
                applyToFuture: false,
            });
        } else {
            setClassBandCapacities({});
            form.reset({
                date: initialDate ?? "",
                startTime: "10:00",
                courseLabel: "",
                classBands: [],
                mode: "ongoing",
                recurringWeeks: DEFAULT_RECURRING_SLOT_WEEKS,
                applyToFuture: false,
            });
        }
    }, [slot, open, initialDate]);

    const selectedBands = form.watch("classBands") || [];
    const mode = form.watch("mode");
    const useRoster = !!slot?.weeklyCapacity && form.watch("applyToFuture");
    const recurringStartDate = form.watch("date");
    const recurringWeeks = form.watch("recurringWeeks");
    const recurringEndDateISO =
        recurringStartDate
        && typeof recurringWeeks === "number"
        && Number.isFinite(recurringWeeks)
        && recurringWeeks > 0
            ? formatJstDate(addJstDays(parseJstDate(recurringStartDate), (recurringWeeks - 1) * 7))
            : null;

    // クラス帯が選択されたときにデフォルト値を設定
    const handleClassBandChange = (band: string, checked: boolean) => {
        if (checked && !classBandCapacities[band]) {
            const defaultLimit = 10;
            const defaultCurrent = 0;
            setClassBandCapacities({
                ...classBandCapacities,
                [band]: {
                    capacityLimit: defaultLimit,
                    capacityCurrent: defaultCurrent,
                    trialParticipantCount: 0,
                }
            });
        }
    };

    const handleSubmit = (data: any) => {
        // クラス帯ごとの設定を含めて送信
        onSave({
            ...data,
            autoExtend: data.mode === "ongoing",
            isRecurring: data.mode === "period",
            recurringWeeks: data.mode === "period" ? data.recurringWeeks : undefined,
            classBandCapacities,
            edited,
            capacityCurrentIsRoster: useRoster,
        });
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="text-xl">
                        {slot ? "枠を編集" : "新しい枠を作成"}
                    </DialogTitle>
                </DialogHeader>
                <Form {...form}>
                    <form onSubmit={form.handleSubmit(handleSubmit)} className="space-y-4">
                        {!slot && courses.length > 0 && (
                            <FormField
                                control={form.control}
                                name="courseId"
                                render={({ field }) => (
                                    <FormItem>
                                        <FormLabel>登録済みコースから選択（省略可）</FormLabel>
                                        <Select onValueChange={handleCourseSelect} value={field.value || ""}>
                                            <FormControl>
                                                <SelectTrigger data-testid="select-slot-course">
                                                    <SelectValue placeholder="コースを選択すると自動入力されます" />
                                                </SelectTrigger>
                                            </FormControl>
                                            <SelectContent>
                                                {courses.map((course) => (
                                                    <SelectItem key={course.id} value={course.id}>
                                                        {course.name} ({course.dayOfWeek} {course.startTime})
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />
                        )}

                        <div className="grid grid-cols-2 gap-4">
                            <FormField
                                control={form.control}
                                name="date"
                                render={({ field }) => {
                                    const slotDateISO = slot ? formatJstDate(slot.date) : "";
                                    return (
                                    <FormItem>
                                        <FormLabel>日付</FormLabel>
                                        {slot ? (
                                            <>
                                                <input {...field} value={slotDateISO} type="hidden" data-testid="input-slot-date" />
                                                <div
                                                    className="flex h-10 items-center rounded-md border border-input bg-muted px-3 py-2 text-sm"
                                                    data-testid="display-slot-date"
                                                >
                                                    {format(parseJstDate(slotDateISO), "yyyy年M月d日(E)", { locale: ja })}
                                                </div>
                                            </>
                                        ) : (
                                            <FormControl>
                                                <Input {...field} type="date" data-testid="input-slot-date" />
                                            </FormControl>
                                        )}
                                        <FormMessage />
                                    </FormItem>
                                    );
                                }}
                            />
                            <FormField
                                control={form.control}
                                name="startTime"
                                render={({ field }) => (
                                    <FormItem>
                                        <FormLabel>開始時刻</FormLabel>
                                        <FormControl>
                                            <Input {...field} type="time" data-testid="input-slot-time" />
                                        </FormControl>
                                        <FormMessage />
                                    </FormItem>
                                )}
                            />
                        </div>

                        <FormField
                            control={form.control}
                            name="courseLabel"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>コース名</FormLabel>
                                    <FormControl>
                                        <Input
                                            {...field}
                                            placeholder="例：月曜10時コース"
                                            data-testid="input-slot-courselabel"
                                        />
                                    </FormControl>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />

                        <FormField
                            control={form.control}
                            name="classBands"
                            render={({ field }) => (
                                <FormItem>
                                    <FormLabel>{slot ? "クラス帯" : "クラス帯（複数選択可）"}</FormLabel>
                                    {slot && (
                                        <p className="text-xs text-muted-foreground mb-2">
                                            ※編集モードではクラス帯の変更はできません
                                        </p>
                                    )}
                                    <div className="space-y-2">
                                        {["初級", "中級", "上級"].map((band) => (
                                            <div key={band} className="flex items-center space-x-2">
                                                <input
                                                    type="checkbox"
                                                    id={`band-${band}`}
                                                    checked={field.value?.includes(band as any)}
                                                    disabled={!!slot}
                                                    onChange={(e) => {
                                                        const currentValue = field.value || [];
                                                        if (e.target.checked) {
                                                            field.onChange([...currentValue, band]);
                                                            handleClassBandChange(band, true);
                                                        } else {
                                                            field.onChange(currentValue.filter((v: string) => v !== band));
                                                        }
                                                    }}
                                                    className="h-4 w-4 rounded border-gray-300"
                                                    data-testid={`checkbox-band-${band}`}
                                                />
                                                <label htmlFor={`band-${band}`} className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
                                                    {band}
                                                </label>
                                            </div>
                                        ))}
                                    </div>
                                    <FormMessage />
                                </FormItem>
                            )}
                        />

                        {selectedBands.length > 0 && (
                            <div className="space-y-4 border-t pt-4">
                                <h3 className="font-semibold text-sm">各クラス帯の定員設定</h3>
                                {selectedBands.map((band) => (
                                    <div key={band} className="border rounded-lg p-4 space-y-3">
                                        <h4 className="font-medium text-sm">{band}</h4>
                                        <div className="grid grid-cols-3 gap-3">
                                            <div>
                                                <Label className="text-xs mb-1 block">定員</Label>
                                                <Input
                                                    type="number"
                                                    value={classBandCapacities[band]?.capacityLimit ?? ''}
                                                    onChange={(e) => {
                                                        const value = e.target.value;
                                                        setEdited(prev => ({ ...prev, capacityLimit: true }));
                                                        const newLimit = value === '' ? 0 : parseInt(value);
                                                        const current = classBandCapacities[band]?.capacityCurrent ?? 0;
                                                        setClassBandCapacities(prev => ({
                                                            ...prev,
                                                            [band]: {
                                                                capacityLimit: newLimit,
                                                                capacityCurrent: current,
                                                                trialParticipantCount: prev[band]?.trialParticipantCount ?? 0,
                                                            },
                                                        }));
                                                    }}
                                                    data-testid={`input-${band}-capacitylimit`}
                                                    className="h-9"
                                                />
                                            </div>
                                            <div>
                                                <Label className="text-xs mb-1 block">
                                                    {slot && !form.watch("applyToFuture") ? "現在の参加者数" : "通常の在籍人数"}
                                                </Label>
                                                <Input
                                                    type="number"
                                                    value={classBandCapacities[band]?.capacityCurrent ?? ''}
                                                    onChange={(e) => {
                                                        const value = e.target.value;
                                                        setEdited(prev => ({ ...prev, capacityCurrent: true }));
                                                        const newCurrent = value === '' ? 0 : parseInt(value);
                                                        const limit = classBandCapacities[band]?.capacityLimit ?? 0;
                                                        setClassBandCapacities(prev => ({
                                                            ...prev,
                                                            [band]: {
                                                                capacityLimit: limit,
                                                                capacityCurrent: newCurrent,
                                                                trialParticipantCount: prev[band]?.trialParticipantCount ?? 0,
                                                            },
                                                        }));
                                                    }}
                                                    data-testid={`input-${band}-capacitycurrent`}
                                                    className="h-9"
                                                />
                                            </div>
                                            <div>
                                                <Label className="text-xs mb-1 block">振替可能枠（自動計算）</Label>
                                                <Input
                                                    type="number"
                                                    value={getMakeupCapacityLimit({
                                                        capacityLimit: classBandCapacities[band]?.capacityLimit ?? 0,
                                                        capacityCurrent: classBandCapacities[band]?.capacityCurrent ?? 0,
                                                        capacityMakeupUsed: 0,
                                                        trialParticipantCount: classBandCapacities[band]?.trialParticipantCount ?? 0,
                                                    })}
                                                    disabled
                                                    data-testid={`input-${band}-capacitymakeupallowed`}
                                                    className="h-9 bg-muted"
                                                />
                                                <p className="text-xs text-muted-foreground mt-1">
                                                    定員 - 現在の参加者数 - 体験者数
                                                </p>
                                                {(classBandCapacities[band]?.trialParticipantCount ?? 0) > 0 && (
                                                    <p className="text-xs text-muted-foreground mt-1">
                                                        体験者: {classBandCapacities[band].trialParticipantCount}名（別枠）
                                                    </p>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        {!slot && (
                            <div className="border-t pt-4 mt-2">
                                <FormField
                                    control={form.control}
                                    name="mode"
                                    render={({ field }) => (
                                        <FormItem>
                                            <FormLabel>開講期間</FormLabel>
                                            <Select value={field.value} onValueChange={field.onChange}>
                                                <FormControl>
                                                    <SelectTrigger data-testid="select-slot-mode"><SelectValue /></SelectTrigger>
                                                </FormControl>
                                                <SelectContent>
                                                    <SelectItem value="ongoing">毎週・終了なし</SelectItem>
                                                    <SelectItem value="period">毎週・期間指定</SelectItem>
                                                    <SelectItem value="single">この日だけ</SelectItem>
                                                </SelectContent>
                                            </Select>
                                            <p className="text-xs text-muted-foreground">
                                                木曜は休館です。1月は4〜31日、その他の月は1〜28日に開講します。
                                            </p>
                                        </FormItem>
                                    )}
                                />
                                {mode === "period" && (
                                    <FormField
                                        control={form.control}
                                        name="recurringWeeks"
                                        render={({ field }) => (
                                            <FormItem className="mt-4">
                                                <FormLabel>作成する週数</FormLabel>
                                                <FormControl>
                                                    <Input
                                                        {...field}
                                                        type="number"
                                                        min="1"
                                                        max={MAX_RECURRING_SLOT_WEEKS}
                                                        onChange={(e) => {
                                                            const value = e.target.value;
                                                            field.onChange(value === "" ? undefined : parseInt(value, 10));
                                                        }}
                                                        data-testid="input-recurring-weeks"
                                                    />
                                                </FormControl>
                                                <p className="text-xs text-muted-foreground">
                                                    {field.value || 0}週間分の枠を作成します
                                                    {recurringEndDateISO ? `（期間の最終日: ${recurringEndDateISO}）` : ""}
                                                </p>
                                                <p className="text-xs text-muted-foreground">
                                                    最大{MAX_RECURRING_SLOT_WEEKS}週間。休館日は除きます。
                                                </p>
                                                <FormMessage />
                                            </FormItem>
                                        )}
                                    />
                                )}
                            </div>
                        )}

                        {slot && (
                            <div className="border-t pt-4 mt-2">
                                <FormField
                                    control={form.control}
                                    name="applyToFuture"
                                    render={({ field }) => (
                                        <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                                            <FormControl>
                                                <input
                                                    type="checkbox"
                                                    checked={field.value}
                                                    onChange={event => {
                                                        field.onChange(event);
                                                        const defaults = event.target.checked && slot.weeklyCapacity ? slot.weeklyCapacity : slot;
                                                        setClassBandCapacities(prev => ({
                                                            ...prev,
                                                            [slot.classBand]: {
                                                                ...prev[slot.classBand],
                                                                capacityLimit: edited.capacityLimit ? prev[slot.classBand].capacityLimit : defaults.capacityLimit,
                                                                capacityCurrent: edited.capacityCurrent ? prev[slot.classBand].capacityCurrent : defaults.capacityCurrent,
                                                            },
                                                        }));
                                                    }}
                                                    className="mt-1"
                                                    data-testid="checkbox-apply-to-future"
                                                />
                                            </FormControl>
                                            <div className="space-y-1 leading-none">
                                                <FormLabel className="font-semibold">
                                                    この日以降の同じコースに適用
                                                </FormLabel>
                                                <p className="text-sm text-muted-foreground">
                                                    {slot.weeklyCourseId
                                                        ? "変更した定員・通常在籍数を今後の自動延長にも適用します。未選択ならこの日だけ変更します。"
                                                        : "同じコース名・曜日・時間・クラス帯の枠に適用します。未選択ならこの日だけ変更します。"}
                                                </p>
                                            </div>
                                        </FormItem>
                                    )}
                                />
                            </div>
                        )}

                        <div className="flex justify-end gap-2 pt-4">
                            <Button
                                type="button"
                                variant="outline"
                                onClick={() => onOpenChange(false)}
                                data-testid="button-cancel-slot"
                            >
                                キャンセル
                            </Button>
                            <Button type="submit" data-testid="button-save-slot">
                                {slot ? "更新" : "作成"}
                            </Button>
                        </div>
                    </form>
                </Form>
            </DialogContent>
        </Dialog>
    );
}
