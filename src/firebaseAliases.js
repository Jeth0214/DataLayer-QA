// Firebase's short internal names, as sent in uploads, and the names its logs show ("screen_view(_vs)").
// Android logs print both, so the Android path learns them as it goes; an iPhone upload only has the short
// name, so they are listed here. Custom and recommended events (view_item_list, purchase…) keep their own
// names in uploads. A short name not listed here is shown as it is.

const EVENT_ALIASES = {
  _vs: 'screen_view',
  _e: 'user_engagement',
  _s: 'session_start',
  _ssr: 'session_start_with_rollout',
  _f: 'first_open',
  _v: 'first_visit',
  _au: 'app_update',
  _ab: 'app_background',
  _ae: 'app_exception',
  _cd: 'app_clear_data',
  _ui: 'app_remove',
  _ou: 'os_update',
  _iap: 'in_app_purchase',
  _cmp: 'campaign_details',
  _err: 'error',
  _ai: 'ad_impression',
  _ac: 'ad_click',
  _aq: 'ad_query',
  _ar: 'ad_reward',
  _aa: 'ad_activeview',
  _xa: 'ad_exposure',
  _xu: 'adunit_exposure',
  _nd: 'notification_dismiss',
  _nf: 'notification_foreground',
  _no: 'notification_open',
  _nr: 'notification_receive',
  _add: 'add_to_cart',
};

const PARAM_ALIASES = {
  _o: 'ga_event_origin',
  _sn: 'ga_screen',
  _sc: 'ga_screen_class',
  _si: 'ga_screen_id',
  _pn: 'ga_previous_screen',
  _pc: 'ga_previous_class',
  _pi: 'ga_previous_id',
  _et: 'engagement_time_msec',
  _c: 'ga_conversion',
  _sid: 'ga_session_id',
  _sno: 'ga_session_number',
};

const USER_PROP_ALIASES = {
  _id: 'user_id',
  _fot: 'first_open_time',
  _fi: 'first_open_after_install',
  _lte: 'lifetime_user_engagement',
  _se: 'session_user_engagement',
  _sid: 'ga_session_id',
  _sno: 'ga_session_number',
  _npa: 'non_personalized_ads',
};

/** Full name for a short one, else the name as it is. `learned` (alias → name) comes from Android logs. */
export function resolveName(kind, name, learned) {
  const table = kind === 'event' ? EVENT_ALIASES : kind === 'userprop' ? USER_PROP_ALIASES : PARAM_ALIASES;
  return table[name] ?? learned?.get?.(name) ?? name;
}
