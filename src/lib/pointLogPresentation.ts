export type PresentablePointLog = { type: string; points: number; status?: string; reason?: string; reasonCode?: string };
export function pointLogPresentation(log: PresentablePointLog) {
  if (log.type === "pending") return {
    label: log.status === "resolved" ? "保留解消" : "付与保留",
    points: 0, signedPoints: "0 pt",
  };
  const reason = log.reasonCode || log.reason;
  return { label: reason === "point_return" ? "利用ポイント返還" : reason === "order_adjustment" ? "購入ポイント調整" : log.type === "add" ? "付与" : "利用", points: log.points,
    signedPoints: `${log.type === "use" ? "-" : "+"}${log.points} pt` };
}
export function summarizePointLogs(logs: PresentablePointLog[]) {
  return {
    addLogsCount: logs.filter(log => log.type === "add").length,
    useLogsCount: logs.filter(log => log.type === "use").length,
    addPointsTotal: logs.filter(log => log.type === "add").reduce((sum, log) => sum + Number(log.points || 0), 0),
    usePointsTotal: logs.filter(log => log.type === "use").reduce((sum, log) => sum + Number(log.points || 0), 0),
  };
}
