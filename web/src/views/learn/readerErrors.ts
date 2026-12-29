import { ApiError } from '../../api/http'

export function readerError(error: unknown) {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      damaged_pdf: 'PDF 文件已损坏，请重新导出后重试。',
      encrypted_pdf: '请先移除 PDF 密码。',
      scanned_pdf: '没有检测到文字层，请先做 OCR。',
      invalid_video: '请使用有效的 B 站或 YouTube 播放地址。',
      invalid_subtitles: '字幕缺少有效的时间信息，请检查格式。',
      invalid_anchor: '选区与原文不匹配，请重新选择或改用局部裁图。',
      upstream_failed: 'AI 提炼服务暂时不可用，请稍后重试。',
      invalid_concepts: '本次提炼结果格式异常，请稍后重试。',
      no_course_content: '当前笔记或资料正文为空，补充内容后再试。',
    }
    if (error.code === 'ai_quota') return '今日 AI 次数已用完。'
    if (error.code === 'storage_quota') return '存储空间不足，请释放空间后重试。'
    if (messages[error.code]) return messages[error.code]
    if (error.code === 'stale_anchor') return '原文版本已变化，请保留原摘录并重新选择。'
    if (error.status === 401 || error.status === 403) return '没有访问权限，请检查登录状态和账号权益。'
    if (error.status === 404) return '资料不存在或你无权查看。'
    if (error.status === 413) return '文件或文字超过大小限制，请缩小后重试。'
    if (error.isQuota) return '额度已用完，仍可继续阅读和写笔记。'
    if (error.isNetwork) return '暂时离线，请在联网后重试。'
  }
  return error instanceof Error ? error.message : '操作未完成，请重试。'
}
