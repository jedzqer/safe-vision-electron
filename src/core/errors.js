'use strict';

/**
 * 统一取消错误：{name:'AbortError', cancelled:true}。
 * 所有取消路径（IPC 触发 / 批处理循环 / 帧读取 / 编码写入）共用此实现，
 * 保证跨 IPC 仍可识别（main.js 按 name 或 cancelled 判断）。
 */
function createAbortError(message = '已取消') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.cancelled = true;
  return err;
}

module.exports = { createAbortError };
