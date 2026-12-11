import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import AuthGate from './AuthGate.jsx'
import { OutlineProvider } from '#outline-provider'
import { markBoot, markNavigation, watchLongTasks, watchHeartbeat } from './lib/boot-timing'
import { probePeers, probeLocks } from './lib/boot-probe'

// ここが「ページを取ってきて、JS を読み終えた」時点。
// これより前はブラウザ任せなので、記録のほうから拾って並べる。
markNavigation()
watchLongTasks()
watchHeartbeat()
markBoot('スクリプト開始', 0)

// ほかの窓が開いていないか、鍵を誰が握っているかは、思い出すより聞くほうが早い。
probePeers().then((peers) => { if (peers !== null) markBoot('ほかの窓', 0, `${peers}個`) })
probeLocks().then((state) => {
  if (state) markBoot('鍵の状態', 0, `握り${state.held.length}・待ち${state.pending.length}`)
})

markBoot('画面の作成を頼んだ', 0)
createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AuthGate>
      <OutlineProvider>
        <App />
      </OutlineProvider>
    </AuthGate>
  </StrictMode>,
)
