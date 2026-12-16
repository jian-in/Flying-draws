// 左侧面板里的「意见」：拍页面时在本机量出来的，加上代理补的设计判断。打了勾的才改，改完重拍逐条对照。
import { useId, useState } from 'react'
import { shortSource } from '../../../shared/codeMode'
import { MAX_MEASURED, type Opinion, type OpinionCheck } from '../../../shared/pageReview'
import { lookAt, pointAt, setOpinion, shownOpinions, usePointed, type ReviewedShot } from '../canvas/pageShots'
import type { Api } from '../canvas/types'
import './PageReview.css'

/** 先露出最碍事的几条，别的点开再看 */
const FIRST = 5
const MARKS: Record<OpinionCheck['state'], string> = { fixed: '✓', still: '✕', gone: '？', look: '？' }

function checkSummary(checks: readonly OpinionCheck[]): string {
  const count = (state: OpinionCheck['state']) => checks.filter((check) => check.state === state).length
  const unsure = count('look') + count('gone')
  return [`上次勾了 ${checks.length} 条`, count('fixed') ? `${count('fixed')} 条好了` : '', count('still') ? `${count('still')} 条还在` : '', unsure ? `${unsure} 条要你看` : ''].filter(Boolean).join('，')
}

export function PageReview({ api, shot, busy, onFix, onAsk, onReshoot }: {
  api: Api
  shot: ReviewedShot
  busy: string | null
  onFix(): void
  onAsk(): void
  onReshoot(): void
}) {
  const ids = useId()
  const pointed = usePointed()
  const [all, setAll] = useState(false)
  const [showQuiet, setShowQuiet] = useState(false)
  const { page } = shot
  const opinions = shownOpinions(page)
  const picked = opinions.filter((o) => o.picked).length
  const quiet = page.opinions?.filter((o) => o.quiet) ?? []
  const rows = opinions.map((o, i) => ({ o, n: i + 1 }))
  const shown = all ? rows : rows.filter(({ o }, i) => i < FIRST || o.picked || o.id === pointed)
  const toggle = (o: Opinion, change: Pick<Opinion, 'picked' | 'quiet'>) => setOpinion(api, shot.id, o.id, change)

  return (
    <section className="fd-proj-section fd-review" aria-label="意见">
      <h3 title={shot.meta.url}>意见<span>{page.title || shot.meta.url}</span></h3>

      {page.checks?.length ? (
        <div className="fd-review-checks">
          <p>{checkSummary(page.checks)}</p>
          <ul>
            {page.checks.map((check, i) => (
              <li key={i} className={`is-${check.state}`}><span aria-hidden="true">{MARKS[check.state]}</span><span><b>{check.title}</b>{check.note}</span></li>
            ))}
          </ul>
        </div>
      ) : null}

      {!page.opinions ? (
        <div className="fd-proj-line">
          <span className="fd-proj-grow fd-pidx-hint">这张是旧版本拍的，没有量过</span>
          <button type="button" className="fd-pidx-selftest-btn" disabled={busy !== null} onClick={onReshoot}>重拍量一下</button>
        </div>
      ) : opinions.length ? (
        <ul className="fd-review-list">
          {shown.map(({ o, n }) => (
            <li key={o.id} className={`${o.picked ? 'is-picked' : ''}${pointed === o.id ? ' is-pointed' : ''}`} onMouseEnter={() => pointAt(o.id)} onMouseLeave={() => pointAt(null)}>
              <div className="fd-review-side">
                <input id={`${ids}${n}`} type="checkbox" checked={Boolean(o.picked)} onChange={() => toggle(o, { picked: !o.picked })} />
                <button
                  type="button" className="fd-review-no" disabled={!o.boxes.length} title={o.boxes.length ? '在截图上看它在哪' : '说的是整个页面'}
                  onClick={() => lookAt(api, shot.id, o.boxes[0])}
                >{n}</button>
              </div>
              <div className="fd-review-body">
                <label htmlFor={`${ids}${n}`} title={`${o.title}\n${o.why}\n${o.fix}`}>
                  <b>{o.title}</b>
                  <span className="fd-review-why">{o.why}</span>
                  <span>{o.fix}</span>
                </label>
                <div className="fd-review-foot">
                  <span title={o.element?.source}>{[o.by ? `${o.by} 提的` : '', o.element?.source ? shortSource(o.element.source) : ''].filter(Boolean).join(' · ')}</span>
                  <button type="button" title="这块画板上以后拍的页面都不再提这一条" onClick={() => toggle(o, { quiet: true, picked: false })}>不用再提</button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="fd-pidx-hint">对比度、字号、点击区域、有没有被切掉都量过了，没看出问题。</p>}
      {rows.length > shown.length || (all && rows.length > FIRST) ? (
        <button type="button" className="fd-review-more" onClick={() => setAll(!all)}>{all ? '只看前面几条' : `还有 ${rows.length - shown.length} 条`}</button>
      ) : null}
      {(all || rows.length <= FIRST) && (page.opinions?.filter((o) => o.kind !== 'taste').length ?? 0) >= MAX_MEASURED ? <p className="fd-pidx-hint">量出来的只列最碍事的 {MAX_MEASURED} 条，改完重拍会接着往下排。</p> : null}
      {quiet.length ? (
        <button type="button" className="fd-review-more" onClick={() => setShowQuiet(!showQuiet)}>{`${quiet.length} 条说过不用再提`}</button>
      ) : null}
      {showQuiet ? (
        <ul className="fd-review-quiet">
          {quiet.map((o) => <li key={o.id}><span>{o.title}</span><button type="button" onClick={() => toggle(o, { quiet: false })}>恢复</button></li>)}
        </ul>
      ) : null}

      <div className="fd-proj-line fd-review-actions">
        <button
          type="button" className="fd-pidx-start fd-proj-grow" disabled={busy !== null || !picked}
          title={picked ? '交给内置代理改，改完自动重拍一张，把勾过的逐条再量一遍' : '先在上面勾要改的'} onClick={onFix}
        >{busy === 'fix' ? '正在交给代理…' : picked ? `照打勾的改（${picked}）` : '照打勾的改'}</button>
        <button
          type="button" className="fd-pidx-selftest-btn" disabled={busy !== null || !page.opinions}
          title="把这张截图发给内置代理，说说量不出来的：主次、对齐、间距、用词。会调用模型" onClick={onAsk}
        >{busy === 'ask' ? '正在交给代理…' : '让代理补几条'}</button>
      </div>
    </section>
  )
}
