/* global __LAB_STAGING__ */
import { createClient } from '@supabase/supabase-js';
import { authSession } from './auth-session.js';
import { fixtureConfig } from './staging-config.js';
import { sessionClientOptions } from './release-config.js';
import { timedFetch } from '../../../src/lib/fetch-timeout.js';

// 実接続は専用モードの明示設定だけ。製品のVITE_*や試験用window設定へフォールバックしない。
export const connection = __LAB_STAGING__ || fixtureConfig(window.labAuthConfig, location.origin);
// 返事の来ない通信が1本あると全部が待たされるので、どの通信も時間で打ち切る（ログインの保存先などは既定のまま）。
export const supabase = createClient(connection.url, connection.key, { ...sessionClientOptions(connection), global: { fetch: timedFetch() } });
export const isSupabaseEnabled = true;
export const sessions = authSession(supabase.auth);
if (connection.mode !== 'production') window.labAuth = { auth: supabase.auth, sessions };
