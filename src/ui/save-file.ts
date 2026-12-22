// iOS 27 drops a share of about 100 MB or more without any error, so larger files are downloaded instead.
const SHARE_BYTES = 90 * 1024 * 1024

export type SaveOutcome = 'shared' | 'cancelled' | 'downloaded' | 'opened'

// An app on the iPhone home screen shows a download on a page of its own, and the file is not saved until it is stored
// from there.
const opensOnPage = () => (navigator as { standalone?: boolean }).standalone === true

export function saveHint(file: File, action = '儲存到『檔案』'): string | null {
  if (file.size <= SHARE_BYTES || !opensOnPage()) return null
  return `檔案比較大，會先打開一頁。在那一頁按「打開方式⋯」，再選「${action}」。`
}

export function canShareFile(file: File): boolean {
  return file.size <= SHARE_BYTES && (navigator.canShare?.({ files: [file] }) ?? false)
}

// Call it from a tap: browsers refuse to share otherwise.
export async function saveFile(file: File): Promise<SaveOutcome> {
  if (canShareFile(file)) {
    try {
      // No title: the iPhone would save it next to the file as a second one, text.txt.
      await navigator.share({ files: [file] })
      return 'shared'
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'cancelled'
    }
  }

  return downloadFile(file)
}

export function downloadFile(file: File): SaveOutcome {
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = file.name
  a.rel = 'noopener'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)

  return opensOnPage() ? 'opened' : 'downloaded'
}
