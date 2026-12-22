import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { strToU8, zipSync } from 'fflate'
import { fakeImagery } from './helpers'

const READY = { timeout: 60_000 }

test.describe.configure({ timeout: 120_000 })

interface Seeded {
  id: string
  stops: string[]
}

async function seed(page: Page, { photos = true, points = 'all' as 'all' | 'one', otherDay = false } = {}): Promise<Seeded> {
  await page.addInitScript(() => localStorage.setItem('thunderforest-key', 'ffffffffffffffffffffffffffffffff'))
  await page.goto('./#/settings')

  return page.evaluate(
    async ({ photos, points, otherDay, STORAGE, CORE }) => {
      const storage = await import(STORAGE)
      const core = await import(CORE)

      const trip = await storage.createTrip({ title: '合歡北峰' })
      const gpx = await (await fetch('/tests/fixtures/hehuan-north.gpx')).text()
      const track = core.parseGpx(otherDay ? gpx.replaceAll('2026-11-0', '2026-10-0') : gpx).points
      await storage.saveTrack(trip.id, points === 'one' ? track.slice(0, 1) : track)

      if (photos) {
        const names = ['hehuan-0720-gps.jpg', 'hehuan-0850-gps.jpg', 'hehuan-0926-summit.jpg', 'hehuan-1015-nogps.jpg']
        const files = await Promise.all(names.map(async (n) => new File([await (await fetch(`/tests/fixtures/${n}`)).blob()], n, { type: 'image/jpeg' })))
        await storage.addPhotos(trip.id, files)
      }

      const dated = (await storage.listPhotos(trip.id))
        .filter((p: { takenAt: number | null }) => p.takenAt !== null)
        .sort((a: { takenAt: number }, b: { takenAt: number }) => a.takenAt - b.takenAt)

      return { id: trip.id as string, stops: dated.map((p: { id: string }) => p.id) }
    },
    { photos, points, otherDay, STORAGE: '/src/storage/index.ts', CORE: '/src/core/index.ts' },
  )
}

const root = (page: Page) => page.locator('[data-phase]')
const distance = async (page: Page) => Number(await page.locator('[data-distance-m]').getAttribute('data-distance-m'))
const popup = (page: Page) => page.getByRole('button', { name: '放大這張照片' })

async function open(page: Page, id: string) {
  await page.goto(`./#/trip/${id}/fly`)
  await expect(root(page)).toHaveAttribute('data-phase', 'ready', READY)
}

test('plays, advances, pauses, and a photo pops up when the flight reaches it', async ({ page }) => {
  const { id, stops } = await seed(page)
  await open(page, id)

  await expect(root(page)).toHaveAttribute('data-state', 'playing')
  await expect.poll(() => distance(page), { timeout: 20_000 }).toBeGreaterThan(0)

  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[0]!, { timeout: 30_000 })
  await expect(page.getByText(`第 1 張，共 ${stops.length} 張`)).toBeVisible()

  await page.getByRole('button', { name: '暫停' }).click()
  await expect(root(page)).toHaveAttribute('data-state', 'paused')
  const paused = await distance(page)
  await page.waitForTimeout(2000)
  expect(await distance(page)).toBe(paused)

  await page.keyboard.press('Space')
  await expect(root(page)).toHaveAttribute('data-state', 'playing')
})

test('next and previous jump to the right stop and photo', async ({ page }) => {
  const { id, stops } = await seed(page)
  await open(page, id)
  await page.getByRole('button', { name: '暫停' }).click()

  const next = page.getByRole('button', { name: '下一張照片' })
  const prev = page.getByRole('button', { name: '上一張照片' })

  await next.click()
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[0]!)
  await next.click()
  await next.click()
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[2]!)
  await expect(page.getByText(`第 3 張，共 ${stops.length} 張`)).toBeVisible()

  await prev.click()
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[1]!)

  await page.keyboard.press('ArrowRight')
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[2]!)
  await expect(root(page)).toHaveAttribute('data-state', 'paused')

  await popup(page).click()
  await expect(page.getByRole('dialog', { name: '照片' })).toBeVisible()
  await page.getByRole('button', { name: '關閉照片' }).click()
  await expect(page.getByRole('dialog', { name: '照片' })).toBeHidden()
  await expect(popup(page)).toBeVisible()
})

test('the enlarged photo keeps the keyboard, and Back closes only the photo', async ({ page }) => {
  await fakeImagery(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { id } = await seed(page)
  await open(page, id)
  await page.getByRole('button', { name: '下一張照片' }).click()
  await popup(page).focus()
  await page.keyboard.press('Enter')

  const enlarged = page.getByRole('dialog', { name: '照片' })
  await expect(enlarged.getByRole('button', { name: '關閉照片' })).toBeFocused()
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => !document.activeElement?.closest('[data-phase] > div'))).toBe(true)

  await page.goBack()
  await expect(enlarged).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}/fly$`))
  await expect(popup(page)).toBeFocused()
})

test('a quick double click on close returns to the journal, not home', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page)
  await page.goto('./#/')
  await page.goto(`./#/trip/${id}`)
  await open(page, id)

  await page.getByRole('button', { name: '關閉播放' }).evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  await expect(page.getByRole('heading', { name: '合歡北峰' })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}$`))
})

test('the second tap of a slower double tap on close does not press the button that appears there', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page)
  await page.goto('./#/')
  await page.goto(`./#/trip/${id}`)
  await open(page, id)

  const gap = await page.getByRole('button', { name: '關閉播放' }).evaluate(async (button: HTMLButtonElement) => {
    const start = performance.now()
    button.click()

    const back = () => document.querySelector<HTMLButtonElement>('button[aria-label="回首頁"]')
    while (!back()) await new Promise(requestAnimationFrame)
    back()!.click()
    return performance.now() - start
  })
  expect(gap, 'the journal must appear within the time of a double tap').toBeLessThan(450)
  await page.waitForTimeout(800)
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}$`))

  await page.getByRole('button', { name: '回首頁' }).click()
  await expect(page).toHaveURL(/#\/$/)
})

test('leaving works while the terrain is still loading', async ({ page }) => {
  await page.route(/wmts\.nlsc\.gov\.tw|elevation-tiles-prod/, () => {})
  const { id } = await seed(page)
  await page.goto(`./#/trip/${id}`)
  await page.goto(`./#/trip/${id}/fly`)
  await expect(page.getByText('正在載入地形與空拍影像…')).toBeVisible()

  await page.getByRole('button', { name: '關閉播放' }).click({ timeout: 5_000 })
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}$`))
})

test('pausing during the opening move holds the camera still', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page)
  await open(page, id)
  await page.waitForTimeout(700)

  const stop = page.locator('.maplibregl-marker[class*="_stop_"]').last()
  await page.getByRole('button', { name: '暫停' }).click()
  const before = await stop.evaluate(el => el.getBoundingClientRect().toJSON())
  await page.waitForTimeout(500)
  const after = await stop.evaluate(el => el.getBoundingClientRect().toJSON())

  expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(3)
})

test('scrolling the wheel over the map pauses the flight', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page, { photos: false })
  await open(page, id)
  await expect.poll(() => distance(page), { timeout: 20_000 }).toBeGreaterThan(0)

  await page.mouse.move(200, 300)
  await page.mouse.wheel(0, -120)
  await expect(root(page)).toHaveAttribute('data-state', 'paused')
  const paused = await distance(page)
  await page.waitForTimeout(700)
  expect(await distance(page)).toBe(paused)
})

test('a photo that finishes loading after the lightbox closes is released', async ({ page }) => {
  await fakeImagery(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { id } = await seed(page)
  await open(page, id)
  await page.getByRole('button', { name: '下一張照片' }).click()
  await expect(popup(page).locator('img')).toBeVisible()

  const urls = await page.evaluateHandle(() => {
    const made: string[] = []
    const released: string[] = []
    const create = URL.createObjectURL.bind(URL)
    const revoke = URL.revokeObjectURL.bind(URL)
    let closing = false
    // Close the lightbox after it requests the JPEG, before IndexedDB can deliver it.
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (key) {
      const request = get.call(this, key)
      const close = document.querySelector<HTMLButtonElement>('button[aria-label="關閉照片"]')
      if (this.name === 'blobs' && close && !closing) {
        closing = true
        queueMicrotask(() => close.click())
      }
      return request
    }
    URL.createObjectURL = (blob) => {
      const url = create(blob)
      if (closing && blob instanceof Blob && blob.type === 'image/jpeg') made.push(url)
      return url
    }
    URL.revokeObjectURL = (url) => {
      released.push(url)
      revoke(url)
    }
    return { made, released }
  })

  await popup(page).tap()
  await expect.poll(() => urls.evaluate(({ made }) => made.length)).toBeGreaterThan(0)
  await expect(page.getByRole('dialog', { name: '照片' })).toBeHidden()
  await page.evaluate(() => { location.hash = '/settings' })
  await expect(page.getByRole('heading', { level: 1, name: '設定' })).toBeVisible()
  await expect.poll(() => urls.evaluate(({ made, released }) => made.filter((url) => !released.includes(url)).length)).toBe(0)
})

test('seeking on the scrubber moves the flight and the end offers a replay', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  await open(page, id)

  await expect(page.getByText(/共 \d+ 張/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: '下一張照片' })).toHaveCount(0)

  const slider = page.getByRole('slider', { name: '播放進度與海拔剖面' })
  await page.getByRole('button', { name: '暫停' }).click()

  const box = (await slider.boundingBox())!
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(slider).toHaveAttribute('aria-valuenow', /^(4[89]|5[0-2])$/)
  expect(await distance(page)).toBeGreaterThan(1600)
  expect(await distance(page)).toBeLessThan(2100)
  await expect(root(page)).toHaveAttribute('data-state', 'paused')

  await page.getByRole('button', { name: '播放', exact: true }).click()
  await page.mouse.click(box.x + box.width * 0.995, box.y + box.height / 2)
  await expect(page.getByRole('button', { name: '重新播放' })).toBeVisible({ timeout: 20_000 })
  await expect(root(page)).toHaveAttribute('data-state', 'ended')

  await page.getByRole('button', { name: '重新播放' }).click()
  await expect(root(page)).toHaveAttribute('data-state', 'playing')
  await expect.poll(() => distance(page), { timeout: 10_000 }).toBeLessThan(500)
})

test('with reduced motion it does not auto-play and still steps through photos', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { id, stops } = await seed(page)
  await open(page, id)

  await page.waitForTimeout(2500)
  await expect(root(page)).toHaveAttribute('data-state', 'paused')
  expect(await distance(page)).toBe(0)

  await page.getByRole('button', { name: '下一張照片' }).click()
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[0]!)
})

test('with a GPX whose times are not real, the clock shows only the shown photo\'s time', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { id, stops } = await seed(page, { otherDay: true })
  await open(page, id)

  const clock = page.locator('span:has(> span[aria-hidden="true"])')
  await expect(clock).toBeHidden()

  await page.getByRole('button', { name: '下一張照片' }).click()
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[0]!)
  await expect(clock).toBeVisible()
  await expect(clock).toHaveText('07:20')
})

test('labels estimated pins while retaining time order and the original GPS', async ({ page }) => {
  await fakeImagery(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => localStorage.setItem('thunderforest-key', 'f'.repeat(32)))
  await page.goto('./#/settings')

  const start = Date.UTC(2026, 9, 31, 4)
  const track = [
    { lat: 24, lon: 121, ele: 100, time: start },
    { lat: 24, lon: 121.01, ele: 150, time: start + 3_600_000 },
  ]
  const fix = (lon: number) => ({ lat: 24, lon, ele: 777, heading: null })
  const photos = [
    { id: 'undated', takenAt: null, gps: fix(121) },
    { id: 'offtrack', takenAt: start + 1_800_000, gps: fix(121.04) },
    { id: 'unknown-location', takenAt: start + 600_000, gps: null },
    { id: 'ontrack', takenAt: start + 900_000, gps: fix(121.0025) },
  ].map(p => ({ ...p, file: 'photos/' + p.id + '.jpg', fileName: p.id + '.jpg', caption: p.id }))
  const manifest = { format: 'hiking-memories-trip', version: 1, trip: { title: '軌跡外的照片', diary: '' }, track, photos }
  const jpeg = readFileSync('tests/fixtures/hehuan-0720-gps.jpg')
  const archive = zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), ...Object.fromEntries(photos.map(p => [p.file, jpeg])) })
  await page.locator('input[type=file]').setInputFiles({ name: 'trip.hiking.zip', mimeType: 'application/zip', buffer: Buffer.from(archive) })
  await page.waitForURL('**/#/trip/*')
  await expect(page.getByText('拍攝時間不詳', { exact: true })).toBeVisible()
  await open(page, page.url().split('/').at(-1)!)

  const pin = page.locator('.maplibregl-marker[class*="_stop_"]')
  const hiker = page.locator('.maplibregl-marker[class*="_hiker_"]')
  const leader = page.locator('svg[class*="leaderLayer"] path')
  const next = page.getByRole('button', { name: '下一張照片' })
  await expect(pin).toHaveCount(3)
  for (const [i, [time, note]] of [
    ['12:10', '依拍攝時間推估位置'],
    ['12:15', 'ontrack'],
    ['12:30', '依拍攝時間推估位置'],
  ].entries()) {
    await next.click()
    await expect(page.getByText(`第 ${i + 1} 張，共 3 張`)).toBeVisible()
    await expect(popup(page)).toContainText(time!)
    await expect(popup(page)).toContainText(note!)
    await expect(hiker).toBeInViewport()
    await expect(leader).not.toHaveAttribute('d', '')
  }
  // The time lies halfway between GPX points at 100 and 150 m. The remote fix is at 777 m.
  await expect(page.locator('[class*="_pill_"]')).toHaveText('12:30海拔 125 公尺')
  await expect(next).toBeDisabled()
})

test('close and Escape return to the journal, also when the player was opened from a link', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  await page.goto('about:blank')
  await open(page, id)

  await page.getByRole('button', { name: '關閉播放' }).click()
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}$`))

  await open(page, id)
  // Slower than a double tap, which is ignored.
  await page.waitForTimeout(460)
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}$`))
})

test('a route with fewer than two points explains itself', async ({ page }) => {
  const { id } = await seed(page, { photos: false, points: 'one' })
  await page.goto(`./#/trip/${id}/fly`)

  await expect(page.getByRole('heading', { name: '路線太短，沒辦法播放' })).toBeVisible()
  await expect(page.getByRole('link', { name: '回到日誌' })).toHaveAttribute('href', `#/trip/${id}`)
})

test('an unknown trip is friendly and links home', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('thunderforest-key', 'ffffffffffffffffffffffffffffffff'))
  await page.goto('./#/trip/no-such-trip/fly')

  await expect(page.getByRole('heading', { name: '找不到這篇回憶' })).toBeVisible()
  await expect(page.getByRole('link', { name: '回首頁' })).toHaveAttribute('href', '#/')
})

test('without the tile servers it says the 3D view needs a network connection', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  await page.route(/wmts\.nlsc\.gov\.tw|elevation-tiles-prod/, (route) => route.abort('internetdisconnected'))
  await page.goto(`./#/trip/${id}/fly`)

  await expect(page.getByText('立體畫面需要網路連線').first()).toBeVisible(READY)
})

test('retries only a completely missing terrain source and starts after it recovers', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page, { photos: false })
  const retries: string[] = []
  await page.exposeFunction('trackRetry', (source: string) => retries.push(source))
  await page.evaluate(async () => {
    const lib = await (await import('/src/map/maplibre.ts' as string)).loadMapLibre()
    const refresh = lib.Map.prototype.refreshTiles
    lib.Map.prototype.refreshTiles = function (source: string) {
      void (window as unknown as { trackRetry: (name: string) => void }).trackRetry(source)
      return refresh.call(this, source)
    }
  })
  let errors = 0
  await page.route('https://s3.amazonaws.com/elevation-tiles-prod/**', async route => {
    if (retries.includes('terrain')) return route.fallback()
    errors++
    return route.abort('failed')
  })
  await open(page, id)
  expect(errors).toBeGreaterThan(0)
  expect(retries).toEqual(['terrain'])
})

test('when no imagery loads at all it does not fly over nothing and offers a retry', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  await page.route(/wmts\.nlsc\.gov\.tw/, () => {})
  await page.goto(`./#/trip/${id}/fly`)

  await expect(root(page)).toHaveAttribute('data-phase', 'network', READY)
  await expect(page.getByText('立體畫面需要網路連線')).toBeVisible()
  await expect(page.getByText(/部分/)).toHaveCount(0)

  await page.unroute(/wmts\.nlsc\.gov\.tw/)
  await page.getByRole('button', { name: '再試一次' }).click()
  await expect(root(page)).toHaveAttribute('data-phase', 'ready', READY)
})

test('when only some imagery fails it plays and says part of it is missing', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  let n = 0
  await page.route(/wmts\.nlsc\.gov\.tw/, (route) => (n++ % 2 ? route.abort('internetdisconnected') : route.continue()))
  await open(page, id)

  const notice = page.getByText(/網路不穩，部分地形或空拍影像沒有載入/)
  await expect(notice).toBeVisible(READY)

  const close = page.getByRole('button', { name: '關閉提醒' })
  const box = (await close.boundingBox())!
  expect(box.width).toBeGreaterThanOrEqual(44)
  expect(box.height).toBeGreaterThanOrEqual(44)

  await close.click()
  await expect(notice).toHaveCount(0)
  await expect(root(page)).toHaveAttribute('data-state', 'playing')

  const slider = page.getByRole('slider', { name: '播放進度與海拔剖面' })
  const track = (await slider.boundingBox())!
  await page.mouse.click(track.x + track.width * 0.995, track.y + track.height / 2)
  await expect(page.getByRole('button', { name: '重新播放' })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: '重新播放' }).click()
  await expect(root(page)).toHaveAttribute('data-state', 'playing')
  await page.waitForTimeout(1500)
  await expect(notice).toHaveCount(0)
  await expect(page.getByRole('button', { name: '關閉提醒' })).toHaveCount(0)
})

test('a few 404s and cancelled requests during a healthy flight show no notice', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  let n = 0
  await page.route(/wmts\.nlsc\.gov\.tw/, (route) => {
    if (n++ % 5 === 4) return route.fulfill({ status: 404, body: '' })
    return route.continue()
  })
  await open(page, id)
  await page.waitForTimeout(8000)

  expect(n).toBeGreaterThan(5)
  await expect(page.getByText(/網路不穩/)).toHaveCount(0)
})

async function hikerInView(page: Page) {
  const hiker = (await page.locator('.maplibregl-marker').last().boundingBox())!
  const card = (await page.locator('[class*="card"]').first().boundingBox())!
  const top = (await page.getByRole('button', { name: '關閉播放' }).boundingBox())!
  const y = hiker.y + hiker.height / 2
  return { y, cardTop: card.y, topBottom: top.y + top.height, cardHeight: card.height }
}

test('in landscape the controls stay compact and the hiker stays in view, also after rotating mid-flight', async ({ page }) => {
  const { id } = await seed(page, { photos: false })

  for (const [w, h] of [
    [844, 390],
    [932, 430],
  ] as const) {
    await page.setViewportSize({ width: w, height: h })
    await open(page, id)
    await page.waitForTimeout(5500)

    const v = await hikerInView(page)
    expect(v.cardHeight).toBeLessThan(h * 0.36)
    expect(v.y).toBeGreaterThan(v.topBottom)
    expect(v.y).toBeLessThan(v.cardTop - 12)
  }

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(1500)
  let v = await hikerInView(page)
  expect(v.y).toBeGreaterThan(v.topBottom)
  expect(v.y).toBeLessThan(v.cardTop - 12)

  await page.setViewportSize({ width: 844, height: 390 })
  await page.waitForTimeout(1500)
  v = await hikerInView(page)
  expect(v.y).toBeGreaterThan(v.topBottom)
  expect(v.y).toBeLessThan(v.cardTop - 12)
})

test('attribution links have a comfortable target and open in a new tab', async ({ page }) => {
  const { id } = await seed(page, { photos: false })
  await open(page, id)

  for (const name of ['內政部國土測繪中心', 'Mapzen']) {
    const link = page.getByRole('link', { name })
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener')

    const box = (await link.boundingBox())!
    const hit = await page.evaluate(
      ({ x, top, bottom }) => [top, bottom].map((y) => document.elementFromPoint(x, y)?.closest('a')?.textContent ?? ''),
      { x: box.x + box.width / 2, top: box.y + box.height / 2 - 11, bottom: box.y + box.height / 2 + 11 },
    )
    expect(hit).toEqual([name, name])
  }
})

test('the speed button cycles 1×, 2× and 4×, and a faster speed covers more ground', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page, { photos: false })
  await open(page, id)

  const speed = page.getByRole('button', { name: /^播放速度/ })
  await expect(speed).toHaveAccessibleName('播放速度 1 倍')
  await expect(speed).toHaveText('1×')

  const slider = page.getByRole('slider', { name: '播放進度與海拔剖面' })
  const covered = async () => {
    await page.getByRole('button', { name: '暫停' }).click()
    await slider.focus()
    await page.keyboard.press('Home')
    await page.keyboard.press('PageUp')
    const from = await distance(page)
    await page.getByRole('button', { name: '播放', exact: true }).click()
    await page.waitForTimeout(5000)
    return (await distance(page)) - from
  }

  await expect(root(page)).toHaveAttribute('data-state', 'playing', { timeout: 20_000 })
  const slow = await covered()

  await speed.click()
  await expect(speed).toHaveAccessibleName('播放速度 2 倍')
  await speed.click()
  await expect(speed).toHaveAccessibleName('播放速度 4 倍')
  await expect(speed).toHaveText('4×')
  const fast = await covered()

  expect(fast).toBeGreaterThan(slow * 1.5)

  await speed.click()
  await expect(speed).toHaveAccessibleName('播放速度 1 倍')
})

test('on a narrow phone the controls fit in one row, also when the flight has ended', async ({ page }) => {
  await fakeImagery(page)
  await page.setViewportSize({ width: 320, height: 568 })
  const { id } = await seed(page)
  await open(page, id)

  const fits = () =>
    page.locator('[class*="controls"]').evaluate((row) => {
      const box = row.getBoundingClientRect()
      const items = Array.from(row.children, (el) => el.getBoundingClientRect())
      return items.every((r, i) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.height <= 64 && (i === 0 || r.left >= items[i - 1]!.right))
    })

  await expect(page.getByRole('button', { name: '下一張照片' })).toBeVisible()
  expect(await fits()).toBe(true)

  const slider = page.getByRole('slider', { name: '播放進度與海拔剖面' })
  const track = (await slider.boundingBox())!
  await page.mouse.click(track.x + track.width * 0.995, track.y + track.height / 2)
  await expect(page.getByRole('button', { name: '重新播放' })).toBeVisible({ timeout: 20_000 })
  expect(await fits()).toBe(true)
})

test('export as video asks for a speed, records with a cancel button, and Escape cancels', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page, { photos: false })
  await open(page, id)

  const exportButton = page.getByRole('button', { name: '匯出影片' })
  test.skip((await exportButton.count()) === 0, 'this browser cannot record a canvas')

  await exportButton.click()
  const ask = page.getByRole('dialog', { name: '匯出成影片' })
  await expect(ask).toBeVisible()
  await expect(root(page)).toHaveAttribute('data-state', 'paused')
  await expect(ask.getByRole('radio', { name: /1×/ })).toBeChecked()
  // The ring is for people who use the keyboard, not for a tap.
  await expect(ask.getByRole('radio', { name: /1×/ })).not.toBeFocused()

  await ask.getByText('2×').click()
  await expect(ask.getByRole('radio', { name: /2×/ })).toBeChecked()
  await expect(page.getByRole('button', { name: /^播放速度/ })).toHaveAccessibleName('播放速度 2 倍')

  await ask.getByRole('button', { name: '開始錄影' }).click()
  const bar = page.getByRole('group', { name: '錄製影片' })
  await expect(bar).toBeVisible()
  await expect(bar.getByRole('button', { name: '取消' })).toBeFocused()
  await expect(root(page)).toHaveAttribute('data-recording', '')
  await expect(page.getByRole('button', { name: '關閉播放' })).toBeHidden()
  await expect(page.getByRole('slider')).toHaveCount(0)
  await expect(root(page)).toHaveAttribute('data-state', 'playing', { timeout: 10_000 })

  await page.keyboard.press('Escape')
  await expect(bar).toBeHidden()
  await expect(page.getByText('已取消錄影。')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`#/trip/${id}/fly$`))
  await expect(page.getByRole('button', { name: '關閉播放' })).toBeVisible()
  await expect(exportButton).toBeFocused()

  await exportButton.click()
  await page.getByRole('button', { name: '開始錄影' }).click()
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: '取消' }).click()
  await expect(bar).toBeHidden()
  await expect(page.getByRole('dialog', { name: '影片做好了' })).toHaveCount(0)
})

test('the movie of a trip over two days shows the distance and elevation in full', async ({ page }) => {
  await fakeImagery(page)
  const { id } = await seed(page, { photos: false })
  await page.evaluate(async (id) => {
    const storage = await import('/src/storage/index.ts' as string)
    const points: { time: number }[] = await storage.getTrack(id)
    const nextDay = points.map((p, i) => (i < points.length / 2 ? p : { ...p, time: p.time + 24 * 3600_000 }))
    await storage.saveTrack(id, nextDay)
  }, id)
  await open(page, id)

  const exportButton = page.getByRole('button', { name: '匯出影片' })
  test.skip((await exportButton.count()) === 0, 'this browser cannot record a canvas')

  const labels = await page.evaluateHandle(() => {
    const seen = new Set<string>()
    const fillText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      seen.add(args[0])
      return fillText.apply(this, args)
    }
    return seen
  })

  await exportButton.click()
  await page.getByRole('button', { name: '開始錄影' }).click()
  await expect.poll(() => labels.evaluate((seen) => [...seen].some((text) => /^已走 [\d.]+ 公里・海拔 [\d,]+ 公尺$/.test(text))), { timeout: 20_000 }).toBe(true)
  expect(await labels.evaluate((seen) => [...seen].filter((text) => text.endsWith('…')))).toEqual([])
  await page.getByRole('button', { name: '取消' }).click()
})

test('export as video records the whole flight and offers the file', async ({ page }) => {
  test.setTimeout(360_000)
  await fakeImagery(page)
  const { id } = await seed(page)
  await open(page, id)

  const exportButton = page.getByRole('button', { name: '匯出影片' })
  test.skip((await exportButton.count()) === 0, 'this browser cannot record a canvas')

  const recording = await page.evaluateHandle(() => {
    const labels = new Set<string>()
    const firstOpacity = new Map<string, number>()
    const photoWidths: number[] = []
    const draw = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: Parameters<typeof draw>) {
      if (args[0] instanceof HTMLImageElement && this.canvas.height >= 1918) {
        photoWidths.push(Number(args.at(-2)) / this.canvas.width)
      }
      return draw.apply(this, args)
    } as typeof draw
    const fillText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (/^\d\d:\d\d$/.test(args[0]) && !firstOpacity.has(args[0])) firstOpacity.set(args[0], this.globalAlpha)
      if (this.globalAlpha === 1) labels.add(args[0])
      return fillText.apply(this, args)
    }
    return { labels, firstOpacity, photoWidths }
  })

  await exportButton.click()
  await page.getByText('4×').click()
  await page.getByRole('button', { name: '開始錄影' }).click()

  const done = page.getByRole('dialog', { name: '影片做好了' })
  await expect(done).toBeVisible({ timeout: 300_000 })
  await expect(root(page)).toHaveAttribute('data-state', 'ended')
  await expect(page.getByRole('group', { name: '錄製影片' })).toHaveCount(0)

  const seconds = await done.locator('video').evaluate(
    (v: HTMLVideoElement) =>
      new Promise<number>((resolve) => {
        const read = () => (Number.isFinite(v.duration) ? resolve(v.duration) : ((v.currentTime = 1e9), v.addEventListener('durationchange', () => resolve(v.duration), { once: true })))
        if (v.readyState >= 1) read()
        else v.addEventListener('loadedmetadata', read, { once: true })
      }),
  )
  expect(seconds).toBeGreaterThan(5)
  const size = await done.locator('video').evaluate((v: HTMLVideoElement) => [v.videoWidth, v.videoHeight])
  expect(size[0]).toBeGreaterThanOrEqual(880)
  expect(size[1]).toBeGreaterThanOrEqual(1918)
  expect(size[1]).toBeLessThanOrEqual(1920)
  expect(await recording.evaluate(r => Math.max(...r.photoWidths))).toBeGreaterThan(0.75)
  expect(await recording.evaluate(r => [...r.firstOpacity])).toEqual([['07:20', 1], ['08:50', 1], ['09:26', 1], ['10:15', 1]])
  expect(await recording.evaluate(r => [...r.labels])).toEqual(expect.arrayContaining(['依拍攝時間推估位置']))

  await page.keyboard.press('Escape')
  const discard = page.getByRole('dialog', { name: '不保留這段影片？' })
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: '回去' }).click()
  await expect(done).toBeVisible()

  const download = page.waitForEvent('download')
  await done.getByRole('button', { name: /^下載/ }).last().click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^合歡北峰-2026-11-07-立體播放\.(mp4|webm)$/)
  await expect(done).toHaveCount(0)
})

test('a frame delay after jumping to a photo at 4× still shows the selected photo', async ({ page }) => {
  await fakeImagery(page)
  await page.clock.install()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { id, stops } = await seed(page)
  await open(page, id)

  await page.getByRole('button', { name: '播放速度 1 倍' }).click()
  await page.getByRole('button', { name: '播放速度 2 倍' }).click()
  await page.clock.pauseAt(await page.evaluate(() => new Date(Date.now() + 500)))
  await page.getByRole('button', { name: '播放', exact: true }).dispatchEvent('click')
  await page.getByRole('button', { name: '下一張照片' }).dispatchEvent('click')
  await page.clock.fastForward(1100)

  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[0]!)
})

test('the photo and its date fit above the controls when turning a small phone', async ({ page }) => {
  const fitWarnings: string[] = []
  page.on('console', message => {
    if (message.text().includes('Map cannot fit within canvas')) fitWarnings.push(message.text())
  })
  await fakeImagery(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { id } = await seed(page)
  await page.evaluate(async id => {
    const db = await import('/src/storage/index.ts' as string)
    const [first] = await db.listPhotos(id)
    await db.updatePhoto(first.id, { caption: '直向與橫向的照片說明'.repeat(15) })
  }, id)
  await open(page, id)
  await page.getByRole('button', { name: '下一張照片' }).click()
  await expect(popup(page).locator('img')).toBeVisible()
  for (const [width, height] of [[320, 568], [568, 320], [390, 844], [1200, 720]] as const) {
    await page.setViewportSize({ width, height })
    if (width === 390) {
      await expect.poll(() => popup(page).locator('img').evaluate(img => img.clientWidth)).toBeGreaterThan(292)
    }
    await expect.poll(() => popup(page).evaluate(btn => {
      const box = (node: Element) => node.getBoundingClientRect()
      const card = box(document.querySelector('[role=slider]')!.parentElement!)
      const figure = box(btn.querySelector('figure')!)
      const image = box(btn.querySelector('img')!)
      const text = box(btn.querySelector('figcaption')!)
      return image.height > 20 && figure.top > 0 && figure.bottom < card.top &&
        text.bottom <= figure.bottom && image.bottom <= figure.bottom
    })).toBe(true)
  }

  await page.setViewportSize({ width: 320, height: 568 })
  await page.addStyleTag({ content: 'html { font-size: 200% }' })
  // The last photo has no GPS, so its note about the estimated place takes several lines.
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一張照片' }).click()
  await expect(popup(page)).toContainText('推估位置')
  await expect.poll(() => popup(page).evaluate(btn => {
    const bottom = (selector: string) => btn.querySelector(selector)!.getBoundingClientRect().bottom
    return btn.querySelector('img')!.clientHeight >= 40 && bottom('figcaption') <= bottom('figure')
  })).toBe(true)

  await page.getByRole('slider').press('End')
  await expect(root(page)).toHaveAttribute('data-state', 'ended')
  await expect(popup(page)).toBeHidden()
  expect(fitWarnings).toEqual([])
})

test('connects the photo only while its pin is visible on the map', async ({ page }) => {
  await fakeImagery(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const wide = { width: 1600, height: 900 }
  await page.setViewportSize(wide)
  const { id, stops } = await seed(page)
  await open(page, id)
  await page.getByRole('button', { name: '下一張照片' }).click()
  await expect(popup(page)).toHaveAttribute('data-photo-id', stops[0]!)

  const line = page.locator('svg[class*="leaderLayer"] path')
  const pin = page.locator('.maplibregl-marker[class*="_stop_"]').first()
  const coveredBy = () => pin.evaluate(el => {
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    if (hit?.closest('button[data-photo-id]')) {
      return 'photo'
    }
    if (hit?.closest('[class*="_card_"]')) {
      return 'controls'
    }
    return hit?.closest('.maplibregl-map') ? 'map' : 'outside'
  })

  await expect.poll(coveredBy).toBe('map')
  await expect(line).not.toHaveAttribute('d', '')

  await page.setViewportSize({ width: 1280, height: 900 })
  await expect.poll(coveredBy).toBe('photo')
  await expect(line).toHaveAttribute('d', '')

  await page.setViewportSize({ width: 320, height: 568 })
  await expect.poll(coveredBy).toBe('controls')
  await expect(line).toHaveAttribute('d', '')

  await page.setViewportSize(wide)
  await expect.poll(coveredBy).toBe('map')
  await expect(line).not.toHaveAttribute('d', '')
})
