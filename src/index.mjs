// 库的统一出口：设备接入、交付签收、闸门核对、报告渲染。
export { DeliveryService, runCase, REPORT_SCHEMA } from './service.mjs';
export { buildMeterLedger, attributeToWindow, matchDeliveryRecords } from './meters.mjs';
export {
  evaluateStartGate,
  normalizeEvent,
  normalizeHold,
  subtractReclaim,
  isFiniteNumber,
  ROLE_OUT,
  ROLE_IN,
  LINE_DEFAULT,
} from './domain.mjs';
export { renderTextReport } from './render.mjs';
