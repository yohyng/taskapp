import { createClient } from '@supabase/supabase-js'
import { timedFetch } from './fetch-timeout.js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

// Returns null if env vars are not set (localStorage-only mode)
export const supabase = supabaseUrl && supabaseAnonKey
  // 返事の来ない通信が1本あると全部が待たされるので、どの通信も時間で打ち切る。
  ? createClient(supabaseUrl, supabaseAnonKey, { global: { fetch: timedFetch() } })
  : null

export const isSupabaseEnabled = !!supabase
