import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import AuthGate from './AuthGate.jsx'
import { OutlineProvider } from '#outline-provider'
import { markBoot, markNavigation, watchLongTasks, watchHeartbeat } from './lib/boot-timing'

// ここが「ページを取ってきて、JS を読み終えた」時点。
// これより前はブラウザ任せなので、記録のほうから拾って並べる。
markNavigation()
watchLongTasks()
watchHeartbeat()
markBoot('スクリプト開始', 0)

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
