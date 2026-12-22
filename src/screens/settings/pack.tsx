import { useState } from 'react'
import { packTrips, type ImportResult, type TripFailure } from '../../storage'
import {
  Button, Card, Dialog, DownloadIcon, ProgressBar, ShareIcon, exportFileName, fileDate, saveFile, saveHint, sizeLabel,
  toast,
} from '../../ui'
import s from './settings.module.css'

type Packing =
  | { phase: 'working'; done: number; total: number }
  | { phase: 'ready'; file: File; packed: number; failed: TripFailure[] }
  | { phase: 'error'; message: string }

export function PackCard({ empty }: { empty: boolean }) {
  const [packing, setPacking] = useState<Packing | null>(null)
  const close = () => setPacking(null)

  const pack = async () => {
    setPacking({ phase: 'working', done: 0, total: 1 })

    try {
      const { blob, packed, failed } = await packTrips(
        (trip) => exportFileName(trip.title, trip.startAt ?? trip.createdAt),
        (done, total) => setPacking({ phase: 'working', done, total }),
      )

      if (packed === 0) return setPacking({ phase: 'error', message: failed[0]?.reason ?? '這台裝置裡沒有回憶可以打包。' })

      const file = new File([blob], `登山回憶-全部-${fileDate(Date.now())}.zip`, { type: 'application/zip' })
      setPacking({ phase: 'ready', file, packed, failed })
    } catch (e) {
      setPacking({ phase: 'error', message: (e as Error).message })
    }
  }

  const save = async (file: File) => {
    const outcome = await saveFile(file)
    if (outcome === 'cancelled') return toast('還沒存下來，打包檔還在這裡')
    if (outcome === 'opened') return

    close()
    if (outcome === 'shared') toast('已交給分享選單，存到「檔案」就有備份了', { tone: 'success' })
    else toast(`已下載 ${file.name}`, { tone: 'success' })
  }

  return (
    <Card radius="md">
      <div className={s.body}>
        <p className={s.text}>把全部回憶打包成一個檔案，包含照片、路線和日記。換手機時，一次就能全部匯入。</p>

        <div className={s.actions}>
          <Button variant="dark" icon={<DownloadIcon size={20} />} disabled={empty} onClick={() => void pack()}>
            打包全部回憶
          </Button>
        </div>
      </div>

      <Dialog
        open={packing !== null}
        onClose={() => packing?.phase !== 'working' && close()}
        title="打包全部回憶"
        actions={
          packing?.phase === 'ready' ? (
            <>
              <Button variant="ghost" onClick={close}>
                關閉
              </Button>
              <Button
                variant="dark"
                icon={'share' in navigator ? <ShareIcon size={20} /> : <DownloadIcon size={20} />}
                onClick={() => void save(packing.file)}
              >
                儲存打包檔
              </Button>
            </>
          ) : (
            packing?.phase === 'error' && (
              <Button variant="dark" onClick={close}>
                好
              </Button>
            )
          )
        }
      >
        {packing?.phase === 'working' && (
          <ProgressBar value={packing.done} max={packing.total} label={`正在打包，已完成 ${packing.done} / ${packing.total} 篇`} />
        )}
        {packing?.phase === 'ready' && (
          <div className={s.result}>
            <p>
              {packing.packed} 篇回憶打包好了：{packing.file.name}（{sizeLabel(packing.file.size)}）。存到「檔案」或雲端硬碟，換手機時再匯入。
            </p>
            {saveHint(packing.file) && <p>{saveHint(packing.file)}</p>}
            <Failures title="沒有打包" failed={packing.failed} />
          </div>
        )}
        {packing?.phase === 'error' && packing.message}
      </Dialog>
    </Card>
  )
}

export function ImportResultDialog({ result, onClose }: { result: ImportResult | null; onClose: () => void }) {
  return (
    <Dialog
      open={result !== null}
      onClose={onClose}
      title="匯入完成"
      actions={
        <Button variant="dark" onClick={onClose}>
          好
        </Button>
      }
    >
      {result && (
        <div className={s.result}>
          <p>{result.imported > 0 ? `匯入了 ${result.imported} 篇回憶。` : '這次沒有匯入新的回憶。'}</p>
          {result.existing > 0 && <p>{result.existing} 篇已經在這台裝置裡，沒有重複匯入。</p>}
          <Failures title="沒有匯入" failed={result.failed} />
        </div>
      )}
    </Dialog>
  )
}

function Failures({ title, failed }: { title: string; failed: TripFailure[] }) {
  if (failed.length === 0) return null

  return (
    <>
      <p>
        {failed.length} 篇{title}：
      </p>
      <ul>
        {failed.map((f, i) => (
          <li key={i}>
            <strong>{f.name}</strong>：{f.reason}
          </li>
        ))}
      </ul>
    </>
  )
}
