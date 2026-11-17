import type {ProxyLabStatus} from "../api/proxyLab";

export type MonitoringLevel=0|1|2;
export const monitoringLabels=["全部关闭","部分开启检测","全部开启"] as const;
export function monitoringSummary(status?:ProxyLabStatus){
  const settings=status?.monitoring;
  const choices=[...(status?.profiles??[]).map(profile=>Boolean(settings?.enabled&&profile.enabled)),Boolean(settings?.enabled&&settings.local_enabled)];
  const enabled=choices.filter(Boolean).length;
  const level:MonitoringLevel=enabled===0?0:enabled===choices.length?2:1;
  return {level,enabled,total:choices.length,label:monitoringLabels[level]};
}
