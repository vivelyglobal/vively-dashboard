/* Website -> Notifications: the sent list (#/website/notifications), a new
   notification (/new), one notification (/n-<id>), the staff inbox (/staff)
   and the fixed reminder rules (/rules).

   Everything goes through one route, POST /api/website/notices (server/website-notices.js),
   which signs the note and talks to the website. The website decides who may send
   to all creators, the type (service or promo, from the kind), the limits and the
   confirm count; this screen only shows and asks.

   Rules: every piece of data is escaped; creators are counted, never named; a number
   that could not be loaded is a dash, never a zero; nothing is sent without a confirm
   step that shows the audience, channel, email state and time; no draft is stored
   (the website has no draft route); email open tracking is not offered.

   Korean strings follow research/pm-next/216 and 221 (staff screens in the formal
   register). The strings written new for this screen are a DRAFT for the Korean reviewer.

   Loaded as a plain script after section.js. */

(function (root) {
  'use strict';

  const inNode = typeof module !== 'undefined' && !!module.exports;
  const WS = inNode ? require('./section.js') : root.WebsiteSection;
  const K = WS.kit;
  const { esc, post } = K;

  const ID_RE = /^[a-f0-9]{24}$/;
  const TITLE_MAX = 60, BODY_MAX = 240;
  const U = { lang: 'en', filters: { camp: '', aud: '', ch: '', date: '', st: '' }, staff: { state: 'open', camp: '' }, campaigns: null, form: null };

  /* ---------------------------------------------------------------- words */
  const T = {
    h: ['Notifications', '알림'],
    sentList: ['Sent', '보낸 알림'], newN: ['New notification', '새 알림 작성'], staffInbox: ['Staff inbox', '스태프 알림함'], rules: ['Reminder rules', '리마인더 규칙'], resultN: ['Application results', '지원 결과 알림'],
    lang: ['Language', '언어'],
    filter: ['Filter notifications', '알림 필터'], clear: ['Clear', '초기화'], clearF: ['Clear filters', '필터 초기화'],
    fCamp: ['Campaign: ', '캠페인: '], fAud: ['Audience: ', '대상: '], fCh: ['Channel: ', '채널: '], fDate: ['Date: ', '기간: '], fSt: ['Status: ', '상태: '],
    all: ['All', '전체'], anyTime: ['Any time', '전체'], d7: ['Last 7 days', '최근 7일'], d30: ['Last 30 days', '최근 30일'],
    title: ['Title', '제목'], audience: ['Audience', '대상'], channel: ['Channel', '채널'], campaign: ['Campaign', '캠페인'], sent: ['Sent', '발송 일시'], status: ['Status', '상태'], readOn: ['Read on website', '웹사이트 알림 읽음'],
    a_all: ['All creators', '모든 크리에이터'], a_campaign: ['One campaign', '특정 캠페인'], a_staff: ['Staff only', '스태프 전용'],
    c_bell: ['Website bell', '웹사이트 알림'], c_email: ['Email', '이메일'], c_both: ['Website bell and email', '웹사이트 알림 + 이메일'],
    s_scheduled: ['Scheduled', '예약 발송'], s_sending: ['Sending', '발송 중'], s_sent: ['Sent', '발송 완료'], s_partial: ['Partly sent', '일부 발송'], s_cancelled: ['Cancelled', '취소됨'], s_failed: ['Failed', '발송 실패'],
    notTracked: ['Not tracked for email', '이메일은 집계하지 않습니다'],
    honesty: ['Read status is recorded for website (bell) notifications only. Email open tracking is not offered.', '읽음 상태는 웹사이트 알림에만 기록됩니다. 이메일은 열람 여부를 추적하지 않습니다.'],
    noMatch: ['No notifications match these filters', '조건에 맞는 알림이 없습니다'], noMatchHelp: ['Try a wider date range or clear the filters.', '기간을 넓히거나 필터를 초기화해 보세요.'],
    none: ['No notifications sent yet', '아직 보낸 알림이 없습니다'], noneHelp: ['Send a notification to creators about a campaign, or write a reminder for staff.', '캠페인 관련 알림을 크리에이터에게 보내거나 스태프 리마인더를 작성해 보세요.'],
    loading: ['Loading', '불러오는 중입니다'], tryAgain: ['Try again', '다시 시도'],
    loadErr: ['Could not load the sent list', '보낸 알림 목록을 불러오지 못했습니다'], loadErrHelp: ['Nothing was changed. Nothing is shown, because an empty list or a zero would be wrong.', '변경된 내용은 없습니다. 빈 목록이나 0건으로 잘못 보일 수 있어 표시하지 않았습니다. 잠시 후 다시 시도해 주세요.'],
    more: ['Older', '더 오래된 알림'], newer: ['Newer', '최근 알림'],
    /* compose */
    back: ['All notifications', '전체 알림'], who: ['Who gets it', '받는 대상'], allCreators: ['All creators', '모든 크리에이터'], oneCamp: ['Creators of one campaign', '특정 캠페인의 크리에이터'],
    staffOnly: ['Staff only (internal reminder)', '스태프 전용 (내부 리마인더)'], pickCamp: ['Pick a campaign', '캠페인을 선택해 주세요'], include: ['Include creators who are', '포함할 크리에이터 상태'],
    st_applied: ['Applied', '지원함'], st_pending: ['Pending', '대기 중'], st_shortlisted: ['Shortlisted', '후보'], st_selected: ['Selected', '확정'], st_approved: ['Approved', '확정'], st_confirmed: ['Confirmed', '확정'], st_done: ['Done', '완료'], st_rejected: ['Not selected', '미선정'],
    kindH: ['What it is', '알림 종류'], k_launch: ['New campaign', '새 캠페인 안내'], k_announcement: ['Announcement', '공지'], k_application_result: ['Application result', '지원 결과'], k_update: ['Update for creators already on the campaign', '캠페인 참여 크리에이터 안내'],
    k_launchH: ['Sent as a promotional notice. Email goes only to creators who agreed to email about new campaigns.', '광고성 알림으로 발송합니다. 이메일은 새 캠페인 소식 이메일 수신에 동의한 크리에이터에게만 보냅니다.'],
    k_announcementH: ['Sent as a promotional notice. Email goes only to creators who agreed to email about new campaigns.', '광고성 알림으로 발송합니다. 이메일은 새 캠페인 소식 이메일 수신에 동의한 크리에이터에게만 보냅니다.'],
    k_updateH: ['Sent as a service notice to creators who are shortlisted, selected, approved, confirmed or done. One campaign only.', '서비스 알림으로 발송합니다. 후보·확정·완료 상태의 크리에이터에게만 보내며, 캠페인을 하나 선택해야 합니다.'],
    how: ['How it is sent', '발송 채널'], bellOpt: ['On the website (bell)', '웹사이트 알림'], bellHelp: ['Read status is tracked', '읽음 여부가 기록됩니다'], mailOpt: ['By email', '이메일'],
    mailHelp: ['Delivered and failed counts only; opens are not tracked', '전달·실패 건수만 표시하며 열람 여부는 추적하지 않습니다'],
    mailStaff: ['Not available for staff reminders. They appear in the staff inbox.', '스태프 리마인더에는 사용할 수 없습니다. 스태프 알림함에 표시됩니다.'],
    message: ['Message', '메시지'], english: ['English', 'English'], korean: ['한국어', '한국어'], empty: ['(empty)', '(비어 있음)'], msgTitle: ['Title', '제목'], msgBody: ['Message', '내용'],
    krHelp: ['Creators see the language of their account. If Korean is empty they see the English text.', '크리에이터에게는 계정 언어로 표시됩니다. 한국어를 비워 두면 영어 문구가 표시됩니다.'],
    addLink: ['Add a link', '링크 추가'], link: ['Link', '링크'], noLink: ['No link', '링크 없음'], lk_campaign: ['This campaign page', '이 캠페인 페이지'], lk_campaigns: ['Campaigns page', '캠페인 목록'], lk_inbox: ['My Page, notifications', '마이페이지 알림함'],
    when: ['When', '발송 시점'], now: ['Send now', '지금 발송'], schedule: ['Schedule', '예약 발송'], dateTime: ['Date and time (Korea time)', '날짜와 시간 (한국 시간)'],
    send: ['Send', '보내기'], test: ['Send test to me', '나에게 테스트 메일 보내기'], previewH: ['What creators will see', '크리에이터 화면 미리보기'], pvBell: ['Bell', '웹사이트 알림'], pvMail: ['Email', '이메일'],
    pvBellNote: ['Shown as the newest item in the bell panel and in the inbox on My Page.', '알림 종 패널과 마이페이지 알림함 맨 위에 표시됩니다.'],
    pvMailNote: ['Layout and footer text are indicative. The email that is sent may differ.', '레이아웃과 하단 안내 문구는 예시입니다. 실제 발송되는 이메일과 다를 수 있습니다.'],
    pvMailOff: ['Email is off. Turn it on under "How it is sent" to send this.', '이메일이 꺼져 있습니다. "발송 채널"에서 켜면 이메일도 보낼 수 있습니다.'],
    ftPromo: ['You received this message because you have a Vively creator account. You can unsubscribe at any time.', 'Vively 크리에이터 계정으로 가입하신 분께 보내는 광고성 메일이에요. 더 이상 받고 싶지 않으시면 아래 \'수신거부\'를 눌러 주세요.'],
    ftService: ['You received this because of your activity on Vively.', 'Vively 활동과 관련해 보내드리는 메일이에요.'],
    openIn: ['Open in Vively', 'Vively에서 보기'], yourTitle: ['Your title appears here', '제목이 여기에 표시됩니다'], yourMsg: ['Your message appears here', '내용이 여기에 표시됩니다'], justNow: ['Just now', '방금'],
    errsHead: ['These need attention before sending:', '발송 전에 확인이 필요한 항목이 있습니다:'],
    eEnT: ['Add an English title', '영어 제목을 입력해 주세요'], eEnB: ['Add an English message', '영어 내용을 입력해 주세요'], eKoBoth: ['Korean needs both a title and a message, or neither', '한국어는 제목과 내용을 모두 입력하거나 모두 비워 주세요'],
    eCamp: ['Pick a campaign', '캠페인을 선택해 주세요'], eStat: ['Pick at least one creator status', '포함할 크리에이터 상태를 하나 이상 선택해 주세요'], eCh: ['Turn on at least one channel', '발송 채널을 하나 이상 켜 주세요'],
    eAt: ['Pick a date and time, or choose Send now', '날짜와 시간을 지정하거나 "지금 발송"을 선택해 주세요'], eUpdate: ['An update goes to one campaign', '캠페인 참여 크리에이터 안내는 캠페인을 하나 선택해야 보낼 수 있습니다'],
    checking: ['Checking the audience', '대상 인원을 확인하는 중입니다'],
    confirmH: ['Send to {who}?', '{who}에게 보내시겠습니까?'], peopleN: ['{n} creators', '크리에이터 {n}명'], staffN: ['staff', '스태프'],
    cAud: ['Audience', '대상'], cType: ['Type', '종류'], cChannel: ['Channel', '발송 채널'], cEmail: ['Email', '이메일'], cWhen: ['When', '발송 시점'], cLang: ['Languages', '언어'], cNow: ['Now', '지금'],
    typePromo: ['Promotional', '광고성'], typeService: ['Service', '서비스'],
    emailLive: ['{n} will be emailed. {a} skipped (no email consent), {b} skipped (no email address). Emails cannot be recalled once sent.', '{n}명에게 이메일을 보냅니다. 이메일 수신에 동의하지 않아 {a}명, 이메일 주소가 없어 {b}명은 제외됩니다. 발송한 이메일은 취소할 수 없습니다.'],
    emailDry: ['Email is in test mode: no email will be sent, only the website notification.', '이메일은 테스트 모드입니다. 이메일은 발송되지 않고 웹사이트 알림만 전달됩니다.'],
    emailNone: ['Not emailed. Read status will be tracked.', '이메일은 발송되지 않으며 읽음 상태가 기록됩니다.'],
    langBoth: ['English + Korean', '영어 + 한국어'], langEn: ['English only. Korean-speaking creators will see English.', '영어만 입력됨. 한국어를 쓰는 크리에이터에게도 영어로 표시됩니다.'],
    sendTo: ['Send to {n}', '{n}명에게 보내기'], keep: ['Keep editing', '계속 수정하기'], keepSched: ['Keep it scheduled', '닫기'], cancel: ['Cancel', '취소'],
    capWide: ['Limit: {max} notifications to all creators a day (used today: {used}) and {mail} email per creator a day.', '한도: 전체 크리에이터 대상 알림 하루 {max}건 (오늘 사용: {max}건 중 {used}건), 이메일은 크리에이터당 하루 {mail}건.'],
    capStaff: ['Staff reminders are not counted against creator limits.', '스태프 리마인더는 크리에이터 발송 한도에 포함되지 않습니다.'],
    capWould: ['The daily limit for all-creator notifications is used up. Choose a campaign instead, or schedule it for another day.', '전체 크리에이터 대상 알림의 하루 한도를 모두 사용했습니다. 특정 캠페인을 선택하거나 다른 날로 예약해 주세요.'],
    sentOk: ['Sent to {who}. Website notifications: {bell}. Emails queued: {mail}.', '{who}에게 발송했습니다. 웹사이트 알림 {bell}건, 이메일 대기 {mail}건.'],
    sentDup: ['This was already sent (same request). Nothing was sent twice.', '이미 발송된 요청입니다. 중복 발송되지 않았습니다.'],
    schedOk: ['Scheduled for {at} to {who}. You can cancel it from the sent list until then.', '{who}에게 {at}에 발송하도록 예약했습니다. 그 전에는 보낸 알림 목록에서 취소할 수 있습니다.'],
    viewRead: ['View read status', '읽음 상태 보기'], sendFail: ['Not sent: ', '발송하지 못했습니다. 잠시 후 다시 시도해 주세요.'],
    testOk: ['Test email sent to your own address. Check your inbox.', '내 이메일 주소로 테스트 메일을 보냈습니다. 받은 편지함을 확인해 주세요.'],
    testFail: ['The test email was not sent ({r}). Nothing else was sent.', '테스트 메일을 보내지 못했습니다. (사유: {r}) 다른 곳에는 발송되지 않았습니다.'],
    testNeed: ['Add an English title and message first', '먼저 영어 제목과 내용을 입력해 주세요'],
    noDraft: ['Drafts are not saved. Nothing is stored until you send.', '임시 저장 기능은 없습니다. 발송하기 전에는 아무것도 저장되지 않습니다.'],
    /* staff item form */
    staffNew: ['New staff reminder', '스태프 리마인더 작성'], due: ['Due date (optional)', '기한 (선택)'], createStaff: ['Add to staff inbox', '스태프 알림함에 추가'], staffAdded: ['Added to the staff inbox', '스태프 알림함에 추가했습니다'],
    /* detail */
    delivered: ['Delivered', '전달'], read: ['Read', '읽음'], unread: ['Unread', '안 읽음'], failed: ['Failed', '실패'], skipped: ['Skipped', '제외'], queued: ['Waiting to send', '발송 대기'],
    tabBell: ['Website (bell)', '웹사이트 알림'], tabMail: ['Email', '이메일'],
    readHelp: ['Read means the signed-in creator opened the notification from the bell or the inbox. Creators are counted, not named.', '로그인한 크리에이터가 알림 종이나 알림함에서 해당 알림을 연 경우 읽음으로 집계됩니다. 크리에이터 이름은 표시되지 않고 인원수만 집계됩니다.'],
    noBell: ['This notification was not sent to the website bell, so there is no read status.', '이 알림은 웹사이트 알림으로 보내지 않아 읽음 상태가 없습니다.'],
    noMail: ['This notification was not sent by email.', '이 알림은 이메일로 보내지 않았습니다.'],
    mailDryNote: ['Email was in test mode when this was sent: no emails went out.', '발송 당시 이메일은 테스트 모드였습니다. 이메일은 발송되지 않았습니다.'],
    mailHelp2: ['Email shows counts only. Email open tracking is not offered.', '이메일은 건수만 표시합니다. 이메일은 열람 여부를 추적하지 않습니다.'],
    skipNoOpt: ['no email consent', '이메일 수신 미동의'], skipNoMail: ['no email address', '이메일 주소 없음'],
    cancelN: ['Cancel this scheduled notification', '예약 발송 취소'], cancelled: ['Cancelled. It will not be sent.', '취소했습니다. 발송되지 않습니다.'],
    cancelAsk: ['Cancel this scheduled notification?', '이 예약 발송을 취소하시겠습니까?'],
    updated: ['Counts are read from the website each time you open this page.', '이 페이지를 열 때마다 웹사이트에서 건수를 새로 불러옵니다.'],
    sample: ['', ''],
    /* staff inbox */
    staffLead: ['{open} open reminders, {un} unread. Every staff member sees the same list. Done applies to everyone; who marked it and when is kept.', '진행 중인 리마인더 {open}건, 안 읽은 알림 {un}건입니다. 모든 스태프에게 같은 목록이 표시됩니다. 완료 처리는 모든 스태프에게 동일하게 적용되며, 처리한 사람과 시각이 기록됩니다.'],
    sOpen: ['Open', '진행 중'], sDone: ['Done', '완료'], markAllRead: ['Mark all read', '모두 읽음 처리'], nothing: ['Nothing here', '표시할 항목이 없습니다'], nothingHelp: ['No reminders match this view.', '이 보기에 해당하는 리마인더가 없습니다.'],
    emptyStaff: ['No staff reminders', '스태프 리마인더가 없습니다'], emptyStaffHelp: ['Reminders written for staff appear here, and every staff member sees the same list.', '스태프용으로 작성한 리마인더가 여기에 표시되며 모든 스태프에게 같은 목록이 보입니다.'],
    createdBy: ['Created by ', '작성: '], doneBy: ['Done by ', '완료: '], markDone: ['Done', '완료'], reopened: ['Reopened', '다시 열었습니다'], markedDone: ['Marked done · by {who}', '완료 처리했습니다 · 처리자: {who}'], you: ['you', '본인'],
    markRead: ['Mark read', '읽음 처리'], whoUnread: ['Who has not read it', '안 읽은 스태프'], allRead: ['Everyone has read it', '모든 스태프가 읽었습니다'], unreadStaff: ['Not read yet: ', '안 읽음: '],
    unreadAria: ['Unread. ', '안 읽음. '], dueOn: ['Due ', '기한 '], allMarked: ['All marked read', '모두 읽음 처리했습니다'],
    /* rules */
    rulesLead: ['These reminders are sent by the website on its own, once a day, to the creators concerned. They are fixed: changing them needs a code change.', '이 리마인더는 웹사이트가 하루에 한 번 자동으로, 해당 크리에이터에게만 보냅니다. 규칙은 고정되어 있으며 변경하려면 개발 작업이 필요합니다.'],
    rWhen: ['When', '시점'], rWho: ['Who gets it', '받는 대상'], rBell: ['Website bell', '웹사이트 알림'], rMail: ['Email', '이메일'], yes: ['Yes', '예'], no: ['No', '아니요'],
    rV3: ['3 days before the visit', '방문 3일 전'], rV2: ['2 days before the visit', '방문 2일 전'], rV1: ['1 day before the visit', '방문 1일 전'], rU7: ['7 days before the content upload date', '콘텐츠 업로드 기한 7일 전'],
    rVWho: ['Creators with an approved application and a visit date', '확정된 지원자 중 방문 일정이 있는 크리에이터'], rUWho: ['Creators with an approved or confirmed application', '확정된 지원자'],
    rV1Mail: ['No: the visit already has its own 24-hour reminder email', '아니요: 방문 24시간 전 안내 이메일이 이미 있습니다'],
    rNotes: ['Reminders are service notices: they go only to the creators concerned. Email is sent between 08:00 and 20:59 Korea time, at most 1 email per creator per day, and only when email sending is switched on at the website.', '리마인더는 서비스 알림이며 해당 크리에이터에게만 보냅니다. 이메일은 한국 시간 08:00~20:59에만 발송하고, 크리에이터당 하루 최대 1건이며, 웹사이트에서 이메일 발송이 켜져 있을 때만 보냅니다.'],
    /* application results (staff-triggered; the text is fixed by the website) */
    resH: ['Notify creators of an application result', '지원 결과 알림 보내기'],
    resLead: ['This is sent by you, per campaign. It is never automatic. It is a service notice about the creator\'s own application, so the email goes to the creators concerned without an opt-in. Each creator gets it once per campaign and result.', '이 알림은 담당자가 캠페인별로 직접 보냅니다. 자동으로 발송되지 않습니다. 크리에이터 본인의 지원 결과에 대한 서비스 알림이므로, 해당 크리에이터에게는 수신 동의 없이 이메일도 발송됩니다. 캠페인과 결과별로 크리에이터당 한 번만 발송됩니다.'],
    resSel: ['Notify confirmed (확정)', '확정 안내 보내기'], resNot: ['Notify not selected', '미선정 안내 보내기'],
    resWho: ['Goes to', '받는 대상'], resSelWho: ['Creators of this campaign whose status is confirmed (확정) only. Earlier steps (applied, shortlisted, selected, approved) are never told', '이 캠페인에서 확정 상태인 크리에이터만 (이전 단계는 대상이 아닙니다)'], resNotWho: ['Creators of this campaign whose application was not accepted (status rejected)', '이 캠페인에서 미선정 상태인 크리에이터'],
    resReason: ['Note to creators (optional, up to 80 characters)', '크리에이터에게 전할 메시지 (선택, 80자 이내). 정중한 해요체로 써 주세요.'], resReasonH: ['No reason for the decision is given unless you type one here.', '여기에 입력하지 않으면 결정 이유는 안내하지 않습니다.'],
    resPreview: ['Preview and send', '미리 보기 후 발송'], resEn: ['English', '영어'], resKo: ['Korean', '한국어'],
    resNobody: ['Nobody is left to notify for this campaign and result (everyone concerned was already notified, or there is nobody with that status).', '이 캠페인과 결과에 알릴 대상이 없습니다. 해당하는 크리에이터가 없거나 이미 모두에게 알렸습니다.'],
    resStatus: ['Application status', '지원 상태'], resEmailNote: ['Also send by email', '이메일로도 보내기'], resPick: ['Pick a campaign', '캠페인을 선택해 주세요'],
    /* errors */
    needSample: ['Sample mode has no notifications. They need the real website connection.', '샘플 모드에서는 알림을 사용할 수 없습니다. 실제 웹사이트 연결이 필요합니다.']
  };
  const tr = (k, vars) => {
    const row = T[k]; let s = row ? row[U.lang === 'ko' ? 1 : 0] : k;
    if (vars) Object.keys(vars).forEach((v) => { s = s.split('{' + v + '}').join(String(vars[v])); });
    return s;
  };

  /* ---------------------------------------------------------------- pure helpers */
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /* Korea time, 24-hour, whatever the browser's own zone is */
  function kst(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return null;
    const d = new Date(t + 9 * 3600 * 1000);
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: String(d.getUTCHours()).padStart(2, '0'), mi: String(d.getUTCMinutes()).padStart(2, '0') };
  }
  function fmtAt(iso, lang) {
    const p = kst(iso); if (!p) return '';
    return (lang || U.lang) === 'ko' ? `${p.mo}월 ${p.d}일 ${p.h}:${p.mi} (한국 시간)` : `${p.d} ${MON[p.mo - 1]}, ${p.h}:${p.mi} (Korea time)`;
  }
  const fmtShort = (iso, lang) => { const p = kst(iso); if (!p) return '-'; return (lang || U.lang) === 'ko' ? `${p.mo}월 ${p.d}일 ${p.h}:${p.mi}` : `${p.d} ${MON[p.mo - 1]}, ${p.h}:${p.mi}`; };
  /* "datetime-local" value read as Korea time */
  function atToIso(v) { return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v || '') ? v + ':00+09:00' : ''; }
  const channelKey = (c) => (c && c.bell && c.email ? 'c_both' : c && c.email ? 'c_email' : 'c_bell');
  const audKey = (a) => (a === 'campaign' ? 'a_campaign' : a === 'staff' ? 'a_staff' : 'a_all');
  const dueFmt = (d) => { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(d || '')); return U.lang === 'ko' && m ? `${Number(m[1])}월 ${Number(m[2])}일` : String(d || ''); };
  // Korean shows one fixed sentence (the website's error texts are English); English adds the website's reason
  const sendFailMsg = (err) => (U.lang === 'ko' ? tr('sendFail') : tr('sendFail') + (err || ''));
  const typeKey = (kind) => (kind === 'update' || kind === 'application_result' ? 'typeService' : 'typePromo');

  /* the form -> the message the website gets (the type is never sent: the website derives it from the kind) */
  function buildBody(f, extra) {
    const body = { audience: { type: f.aud } };
    if (f.aud === 'campaign') { body.audience.campaignId = f.camp; body.audience.statuses = f.kind === 'update' ? undefined : f.statuses.reduce((a, s) => a.concat(s === 'confirmed' ? ['selected', 'approved', 'confirmed'] : [s]), []); if (body.audience.statuses === undefined) delete body.audience.statuses; }
    body.kind = f.kind;
    body.channels = { bell: !!f.bell, email: !!f.email };
    body.title = f.en.t.trim(); body.message = f.en.b.trim();
    if (f.ko.t.trim() || f.ko.b.trim()) { body.titleKo = f.ko.t.trim(); body.messageKo = f.ko.b.trim(); }
    if (f.link) body.link = f.link === 'campaign' ? 'campaigns.html?campaign=' + f.camp : f.link === 'campaigns' ? 'campaigns.html' : 'my-page.html#notifications';
    if (f.when === 'later') { const iso = atToIso(f.at); if (iso) body.scheduleAt = iso; }
    return Object.assign(body, extra || {});
  }
  /* what must be fixed before the confirm step; [] means ready */
  function validate(f) {
    const errs = [];
    if (f.aud === 'staff') {
      if (!f.en.t.trim()) errs.push(['eEnT', 'm-title']);
      return errs;
    }
    if (f.aud === 'campaign') {
      if (!ID_RE.test(f.camp || '')) errs.push(['eCamp', 'c-camp']);
      else if (f.kind !== 'update' && !f.statuses.length) errs.push(['eStat', 'c-camp']);
    }
    if (f.kind === 'update' && f.aud !== 'campaign') errs.push(['eUpdate', 'k-update']);
    if (!f.bell && !f.email) errs.push(['eCh', 'ch-bell']);
    if (!f.en.t.trim()) errs.push(['eEnT', 'm-title']);
    if (!f.en.b.trim()) errs.push(['eEnB', 'm-body']);
    if (!!f.ko.t.trim() !== !!f.ko.b.trim()) errs.push(['eKoBoth', 'm-title']);
    if (f.when === 'later' && !atToIso(f.at)) errs.push(['eAt', 'm-at']);
    return errs;
  }
  const newForm = () => ({ aud: 'all_creators', camp: '', statuses: ['applied', 'pending'], kind: 'launch', bell: true, email: false, en: { t: '', b: '' }, ko: { t: '', b: '' }, ml: 'en', link: '', when: 'now', at: '', dueDate: '' });
  const requestId = () => {
    const a = new Uint8Array(12);
    (root.crypto || require('crypto').webcrypto).getRandomValues(a);
    return 'n' + Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
  };
  const matches = (n, F) => {
    if (F.ch === 'bell' && !(n.channels.bell && !n.channels.email)) return false;
    if (F.ch === 'email' && !(n.channels.email && !n.channels.bell)) return false;
    if (F.ch === 'both' && !(n.channels.bell && n.channels.email)) return false;
    if (F.date) { const t = Date.parse(n.createdAt); if (!Number.isFinite(t) || Date.now() - t > Number(F.date) * 86400000) return false; }
    return true;
  };

  /* ---------------------------------------------------------------- shell */
  const dash = (v) => (v === null || v === undefined ? '-' : String(v));
  const num = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '-');
  const link = (href, text, cls) => `<a class="${cls || 'wb-btn ghost'}" href="${href}">${esc(text)}</a>`;
  function nav(tab) {
    const items = [['', 'sentList', '#/website/notifications'], ['new', 'newN', '#/website/notifications/new'], ['result', 'resultN', '#/website/notifications/result'], ['staff', 'staffInbox', '#/website/notifications/staff'], ['rules', 'rules', '#/website/notifications/rules']];
    const cur = !tab ? '' : /^n-/.test(tab) ? '' : tab;
    return `<div class="wn-nav"><nav aria-label="${esc(tr('h'))}">${items.map(([t, k, h]) => `<a href="${h}"${t === cur ? ' aria-current="page"' : ''}>${esc(tr(k))}</a>`).join('')}</nav>
      <div class="wn-lang" role="group" aria-label="${esc(tr('lang'))}"><button type="button" data-wn="lang" data-l="en" aria-pressed="${U.lang === 'en'}">EN</button><button type="button" data-wn="lang" data-l="ko" aria-pressed="${U.lang === 'ko'}" lang="ko">한국어</button></div></div>`;
  }
  const errBox = (res, retry) => `<div class="wb-note bad" role="alert"><b>${esc(tr('loadErr'))}.</b> ${esc(res.error || '')} ${esc(tr('loadErrHelp'))} ${retry ? `<button type="button" class="wb-btn xs" data-wn="retry">${esc(tr('tryAgain'))}</button>` : ''}</div>`;
  const skel = () => `<div role="status"><div class="skel" style="width:60%"></div><div class="skel"></div><div class="skel" style="width:80%"></div><p class="small">${esc(tr('loading'))}</p></div>`;
  const say = (view, msg) => { const l = view.querySelector('.wn-live'); if (l) { l.textContent = ''; setTimeout(() => { l.textContent = msg; }, 30); } };
  /* one shared confirm dialog; lines are [label, text] pairs, all escaped */
  function confirmDialog(view, o) {
    const d = document.createElement('dialog'); d.className = 'wn-dlg'; d.setAttribute('aria-labelledby', 'wn-dlg-t');
    d.innerHTML = `<h2 id="wn-dlg-t">${esc(o.title)}</h2><ul>${o.lines.map((l) => `<li>${l[0] ? `<b>${esc(l[0])}</b> ` : ''}<span>${esc(l[1])}</span></li>`).join('')}</ul>
      <div class="wn-dact"><button type="button" data-no>${esc(o.no)}</button><button type="button" class="primary" data-yes>${esc(o.yes)}</button></div>`;
    view.appendChild(d);
    const close = () => { try { d.close(); } catch (e) { d.removeAttribute('open'); } d.remove(); };
    d.querySelector('[data-no]').addEventListener('click', close);
    d.querySelector('[data-yes]').addEventListener('click', () => { close(); o.onYes(); });
    d.addEventListener('cancel', () => d.remove());
    if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    d.querySelector('[data-no]').focus();
  }
  async function campaignList() {
    if (U.campaigns) return U.campaigns;
    const items = [];
    for (let page = 1; page <= 20; page++) {
      const r = await K.get('campaigns', { page, pageSize: 50, sort: 'created_desc' });
      if (!r.ok) return null;
      items.push(...r.data.items.map((c) => ({ id: c.id, title: c.title || c.id })));
      if (page >= r.data.totalPages) break;
    }
    U.campaigns = items;
    return items;
  }
  const campTitle = (id) => { const c = (U.campaigns || []).find((x) => x.id === id); return c ? c.title : id ? id.slice(0, 6) + '...' : '-'; };
  const optionsHtml = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('');
  const frame = (tab, inner) => `<div class="wb wn" lang="${U.lang}">${nav(tab)}<div class="wn-live sr-only" role="status" aria-live="polite"></div>${inner}</div>`;

  /* ---------------------------------------------------------------- sent list */
  function readCell(n) {
    if (n.state === 'scheduled' || n.state === 'cancelled') return '<span class="muted">-</span>';
    if (!n.channels.bell) return `<span class="muted">${esc(tr('notTracked'))}</span>`;
    const d = n.counts.delivered, r = n.counts.read, pct = d ? Math.round(r / d * 100) : 0;
    const t = U.lang === 'ko' ? `${num(d)}명 중 ${num(r)}명` : `${num(r)} of ${num(d)}`;
    return `<span class="wn-num">${esc(t)}</span><div class="wn-bar" aria-hidden="true"><i style="width:${pct}%"></i></div>`;
  }
  function statusCell(n) {
    const s = esc(tr('s_' + n.state));
    if (n.state === 'partial' || (n.channels.email && n.counts.emailFailed > 0)) {
      const t = U.lang === 'ko' ? `${n.counts.emailSent}건 전달, ${n.counts.emailFailed}건 실패` : `${n.counts.emailSent} delivered, ${n.counts.emailFailed} failed`;
      return `<span><i class="wn-pd"></i>${s}</span><span class="wn-sub">${esc(t)}</span>`;
    }
    if (n.state === 'sending') { const t = U.lang === 'ko' ? `${num(n.confirmedCount)}명 중 ${num(n.counts.delivered)}명` : `${num(n.counts.delivered)} of ${num(n.confirmedCount)}`; return `<span>${s}</span><span class="wn-sub wn-num">${esc(t)}</span>`; }
    return `<span>${s}</span>`;
  }
  function listRows(items) {
    return items.map((n) => {
      const aud = tr(audKey(n.audience)) + (n.audience === 'campaign' ? ' · ' + campTitle(n.campaignId) : '') + ` (${num(n.confirmedCount)})`;
      const when = n.state === 'scheduled' ? (U.lang === 'ko' ? '예약 ' : 'Scheduled ') + fmtShort(n.scheduledFor) : fmtShort(n.sentAt || n.createdAt);
      return `<tr class="row"><td><a class="tt" href="#/website/notifications/n-${esc(n.id)}">${esc(n.title)}</a></td>
        <td data-l="${esc(tr('audience'))}">${esc(aud)}</td><td data-l="${esc(tr('channel'))}">${esc(tr(channelKey(n.channels)))}</td>
        <td data-l="${esc(tr('campaign'))}">${esc(n.campaignId ? campTitle(n.campaignId) : '-')}</td><td data-l="${esc(tr('sent'))}">${esc(when)}</td>
        <td data-l="${esc(tr('status'))}">${statusCell(n)}</td><td data-l="${esc(tr('readOn'))}">${readCell(n)}</td></tr>`;
    }).join('');
  }
  function filterLine() {
    const F = U.filters, sel = (id, key, prefix, opts, aria) => `<select class="wn-fl${F[key] ? ' on' : ''}" id="${id}" data-wn="filter" data-key="${key}" aria-label="${esc(aria)}">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === F[key] ? ' selected' : ''}>${esc(prefix + l)}</option>`).join('')}</select>`;
    const camps = [['', tr('all')]].concat((U.campaigns || []).map((c) => [c.id, c.title]));
    return `<div class="wn-fline" role="group" aria-label="${esc(tr('filter'))}">
      ${sel('f-camp', 'camp', tr('fCamp'), camps, tr('campaign'))}
      ${sel('f-aud', 'aud', tr('fAud'), [['', tr('all')]].concat(['all_creators', 'campaign'].map((a) => [a, tr(audKey(a))])), tr('audience'))}
      ${sel('f-ch', 'ch', tr('fCh'), [['', tr('all')]].concat([['bell', tr('c_bell')], ['email', tr('c_email')], ['both', tr('c_both')]]), tr('channel'))}
      ${sel('f-date', 'date', tr('fDate'), [['', tr('all')], ['7', tr('d7')], ['30', tr('d30')]], tr('fDate').replace(': ', ''))}
      ${sel('f-st', 'st', tr('fSt'), [['', tr('all')]].concat(['sent', 'sending', 'partial', 'scheduled', 'cancelled', 'failed'].map((s) => [s, tr('s_' + s)])), tr('status'))}
      ${Object.keys(F).some((k) => F[k]) ? `<button type="button" class="wb-btn" data-wn="clear">${esc(tr('clear'))}</button>` : ''}</div>`;
  }
  async function renderList(view, mine, page) {
    const head = `<div class="wn-head"><div><h2>${esc(tr('h'))}</h2></div><div class="wn-acts">${link('#/website/notifications/staff', tr('staffInbox'))}${link('#/website/notifications/new', tr('newN'), 'wb-btn wn-primary')}</div></div>`;
    view.innerHTML = frame('', head + skel());
    const F = U.filters;
    const [camps, res] = await Promise.all([campaignList(), post('notices', Object.assign({ action: 'list', page }, F.camp ? { campaignId: F.camp } : {}, F.aud ? { audience: F.aud } : {}, F.st ? { state: F.st } : {}))]);
    if (!view.isConnected || K.S.seq !== mine) return;
    const wrap = view.querySelector('.wn');
    const put = (html) => { wrap.innerHTML = nav('') + '<div class="wn-live sr-only" role="status" aria-live="polite"></div>' + head + html; wire(view, mine, { page }); };
    if (!res.ok) { put(errBox(res, true)); return; }
    const rows = res.items.filter((n) => matches(n, F));
    const filtered = Object.keys(F).some((k) => F[k]);
    let body;
    if (!res.items.length && !filtered && page === 1) body = `<div class="wn-state"><h3>${esc(tr('none'))}</h3><p>${esc(tr('noneHelp'))}</p>${link('#/website/notifications/new', tr('newN'), 'wb-btn wn-primary')}</div>`;
    else if (!rows.length) body = filterLine() + `<div class="wn-state"><h3>${esc(tr('noMatch'))}</h3><p>${esc(tr('noMatchHelp'))}</p><button type="button" class="wb-btn" data-wn="clear">${esc(tr('clearF'))}</button></div>`;
    else body = filterLine() + `<div class="wb-tbl-wrap"><table class="wn-tbl"><thead><tr>${['title', 'audience', 'channel', 'campaign', 'sent', 'status', 'readOn'].map((k) => `<th scope="col">${esc(tr(k))}</th>`).join('')}</tr></thead><tbody>${listRows(rows)}</tbody></table></div>`;
    const pager = (page > 1 || res.hasMore) ? `<div class="wn-pager">${page > 1 ? `<button type="button" class="wb-btn" data-wn="page" data-p="${page - 1}">${esc(tr('newer'))}</button>` : ''}${res.hasMore ? `<button type="button" class="wb-btn" data-wn="page" data-p="${page + 1}">${esc(tr('more'))}</button>` : ''}</div>` : '';
    put(body + pager + `<p class="wn-help">${esc(tr('honesty'))}</p>`);
  }

  /* ---------------------------------------------------------------- detail */
  async function renderDetail(view, mine, id, tabSel) {
    view.innerHTML = frame('', `<p>${link('#/website/notifications', tr('back'))}</p>${skel()}`);
    const [, res] = await Promise.all([campaignList(), post('notices', { action: 'detail', noticeId: id })]);
    if (!view.isConnected || K.S.seq !== mine) return;
    const wrap = view.querySelector('.wn');
    const back = `<p>${link('#/website/notifications', tr('back'))}</p>`;
    if (!res.ok) { wrap.innerHTML = nav('') + back + errBox(res, true); wire(view, mine, { id }); return; }
    const n = res.notice, c = n.counts;
    const hasBell = n.channels.bell, hasMail = n.channels.email;
    const tab = tabSel || (hasBell ? 'bell' : 'mail');
    const delivered = c.delivered, un = Math.max(0, delivered - c.read), pct = delivered ? Math.round(c.read / delivered * 100) : 0;
    const meta = [tr(audKey(n.audience)) + (n.campaignId ? ' · ' + campTitle(n.campaignId) : ''), tr(channelKey(n.channels)), tr(typeKey(n.kind)), n.state === 'scheduled' ? fmtAt(n.scheduledFor) : fmtAt(n.sentAt || n.createdAt)].join(' · ');
    const bellPane = hasBell ? `<div class="wn-sum"><div><div class="wn-big">${num(delivered)}</div><div class="wn-cap">${esc(tr('delivered'))}</div></div>
        <div><div class="wn-big wn-rd">${num(c.read)}</div><div class="wn-cap">${esc(tr('read'))}${delivered ? ' · ' + pct + '%' : ''}</div></div><div><div class="wn-big">${num(un)}</div><div class="wn-cap">${esc(tr('unread'))}</div></div></div>
        <div class="wn-bar wide" aria-hidden="true"><i style="width:${pct}%"></i></div><p class="wn-help">${esc(tr('readHelp'))}</p><p class="wn-help">${esc(tr('updated'))}</p>`
      : `<p class="wn-help">${esc(tr('noBell'))}</p>`;
    const mailPane = hasMail ? `<div class="wn-sum"><div><div class="wn-big">${num(c.emailSent)}</div><div class="wn-cap">${esc(tr('delivered'))}</div></div>
        <div><div class="wn-big${c.emailFailed ? ' wn-bad' : ''}">${num(c.emailFailed)}</div><div class="wn-cap">${esc(tr('failed'))}</div></div>
        <div><div class="wn-big">${num(c.emailQueued)}</div><div class="wn-cap">${esc(tr('queued'))}</div></div>
        <div><div class="wn-big">${num(c.emailSkipped)}</div><div class="wn-cap">${esc(tr('skipped'))}</div></div></div>
        <p class="wn-help">${esc(tr('skipNoOpt'))}: ${num(c.skippedNoOptIn)} · ${esc(tr('skipNoMail'))}: ${num(c.skippedNoEmail)}</p>
        ${n.emailMode === 'dry-run' ? `<div class="wn-callout warn" role="status">${esc(tr('mailDryNote'))}</div>` : ''}<p class="wn-help">${esc(tr('mailHelp2'))}</p>`
      : `<p class="wn-help">${esc(tr('noMail'))}</p>`;
    const text = `<div class="wn-msg"><p class="wn-msg-t">${esc(n.title)}</p><p>${esc(n.message)}</p>${n.titleKo ? `<p class="wn-msg-t" lang="ko">${esc(n.titleKo)}</p><p lang="ko">${esc(n.messageKo)}</p>` : ''}</div>`;
    wrap.innerHTML = nav('') + '<div class="wn-live sr-only" role="status" aria-live="polite"></div>' + back + `<h2>${esc(n.title)}</h2><p class="wn-lead">${esc(meta)}</p>${text}
      ${n.state === 'scheduled' ? `<p><button type="button" class="wb-btn" data-wn="cancel-notice" data-id="${esc(n.id)}">${esc(tr('cancelN'))}</button></p>` : ''}
      <div class="wn-tabs" role="tablist" aria-label="${esc(tr('channel'))}"><button type="button" role="tab" data-wn="dtab" data-t="bell" aria-selected="${tab === 'bell'}">${esc(tr('tabBell'))}</button><button type="button" role="tab" data-wn="dtab" data-t="mail" aria-selected="${tab === 'mail'}">${esc(tr('tabMail'))}</button></div>
      <div role="tabpanel">${tab === 'bell' ? bellPane : mailPane}</div><p class="wn-help">${esc(tr('honesty'))}</p>`;
    wire(view, mine, { id, detail: true });
  }

  /* ---------------------------------------------------------------- compose */
  function previewHtml(f, pv) {
    const m = U.lang === 'ko' && (f.ko.t || f.ko.b) ? f.ko : f.en;
    const t = m.t || tr('yourTitle'), b = m.b || tr('yourMsg');
    if (pv === 'mail') {
      const promo = f.kind !== 'update';
      return `<div class="wn-pv"><div class="wn-pv-h">${esc(tr('msgTitle'))}: ${esc(t)}</div><div class="wn-em"><div class="wn-sj">${esc(t)}</div><div>${esc(b)}</div><span class="wn-cta">${esc(tr('openIn'))}</span>
        <div class="wn-ft">${esc(tr(promo ? 'ftPromo' : 'ftService'))}</div></div></div><p class="wn-help">${esc(f.email ? tr('pvMailNote') : tr('pvMailOff'))}</p>`;
    }
    return `<div class="wn-pv"><div class="wn-pv-h">${esc(tr('h'))}</div><div class="wn-bi"><span class="wn-dot"></span><div><b>${esc(t)}</b><span>${esc(b)}</span><small>${esc(tr('justNow'))}</small></div></div></div><p class="wn-help">${esc(tr('pvBellNote'))}</p>`;
  }
  function composeHtml(f) {
    const staff = f.aud === 'staff', camps = U.campaigns || [];
    const m = f[f.ml];
    const statuses = ['applied', 'pending', 'shortlisted', 'confirmed', 'done'];   // one 확정 box: it covers the website's selected, approved and confirmed
    const radio = (name, val, cur, label, extra) => `<label class="wn-rr"><input type="radio" name="${name}" value="${val}"${val === cur ? ' checked' : ''}${extra && extra.dis ? ' disabled' : ''}${extra && extra.id ? ` id="${extra.id}"` : ''}><span>${esc(label)}${extra && extra.hint ? `<span class="wn-hp">${esc(extra.hint)}</span>` : ''}</span></label>`;
    const kinds = ['launch', 'announcement', 'update'].map((k) => radio('kind', k, f.kind, tr('k_' + k), { hint: tr('k_' + k + 'H'), dis: k === 'update' && f.aud !== 'campaign', id: 'k-' + k })).join('');
    const campSel = `<div class="wn-field"><label for="c-camp">${esc(tr('campaign'))}</label><select class="wn-fl on" id="c-camp" data-wn="camp"><option value="">${esc(tr('pickCamp'))}</option>${optionsHtml(camps.map((c) => [c.id, c.title]), f.camp)}</select></div>`;
    const stat = f.kind === 'update' ? '' : `<fieldset class="wn-fs"><legend class="sr-only">${esc(tr('include'))}</legend>${statuses.map((s) => `<label class="wn-rr"><input type="checkbox" data-wn="status" value="${s}"${f.statuses.indexOf(s) !== -1 ? ' checked' : ''}><span>${esc(tr('st_' + s))}</span></label>`).join('')}</fieldset>`;
    const links = [['', tr('noLink')]].concat(f.aud === 'campaign' && ID_RE.test(f.camp || '') ? [['campaign', tr('lk_campaign')]] : [], [['campaigns', tr('lk_campaigns')], ['inbox', tr('lk_inbox')]]);
    return `${/* the form does not submit; Send opens the confirm step */ ''}
      <div class="wn-errors wn-callout bad" id="wn-errs" role="alert" tabindex="-1" hidden></div>
      <div class="wn-compose"><form id="wn-form" novalidate>
        <div class="wn-sec"><h3 id="aud-h">${esc(tr('who'))}</h3><div role="radiogroup" aria-labelledby="aud-h">
          ${radio('aud', 'all_creators', f.aud, tr('allCreators'))}${radio('aud', 'campaign', f.aud, tr('oneCamp'))}
          ${f.aud === 'campaign' ? `<div class="wn-sub-opts">${campSel}${stat}</div>` : ''}${radio('aud', 'staff', f.aud, tr('staffOnly'))}</div></div>
        ${staff ? `<div class="wn-sec"><h3>${esc(tr('message'))}</h3><div class="wn-write"><label for="m-title" class="sr-only">${esc(tr('msgTitle'))}</label><input type="text" id="m-title" maxlength="${TITLE_MAX}" value="${esc(f.en.t)}" placeholder="${esc(tr('msgTitle'))}" data-wn="field" data-f="t" autocomplete="off">
            <label for="m-body" class="sr-only">${esc(tr('msgBody'))}</label><textarea id="m-body" maxlength="${BODY_MAX}" placeholder="${esc(tr('msgBody'))}" data-wn="field" data-f="b">${esc(f.en.b)}</textarea></div>
            <div class="wn-two"><div class="wn-field">${campSel.replace('id="c-camp"', 'id="c-camp-s"').replace('for="c-camp"', 'for="c-camp-s"').replace('<option value="">' + esc(tr('pickCamp')) + '</option>', '<option value="">' + esc(tr('noLink')) + '</option>')}</div>
            <div class="wn-field"><label for="m-due">${esc(tr('due'))}</label><input type="date" id="m-due" value="${esc(f.dueDate)}" data-wn="due"></div></div></div>`
      : `<div class="wn-sec"><h3 id="kind-h">${esc(tr('kindH'))}</h3><div role="radiogroup" aria-labelledby="kind-h">${kinds}</div></div>
        <div class="wn-sec"><h3 id="ch-h">${esc(tr('how'))}</h3><div role="group" aria-labelledby="ch-h">
          <label class="wn-rr"><input type="checkbox" id="ch-bell" data-wn="ch" data-c="bell"${f.bell ? ' checked' : ''}><span>${esc(tr('bellOpt'))}<span class="wn-hp">${esc(tr('bellHelp'))}</span></span></label>
          <label class="wn-rr"><input type="checkbox" id="ch-email" data-wn="ch" data-c="email"${f.email ? ' checked' : ''}><span>${esc(tr('mailOpt'))}<span class="wn-hp">${esc(tr('mailHelp'))}</span></span></label></div></div>
        <div class="wn-sec"><h3>${esc(tr('message'))}</h3>
          <div class="wn-tabs" role="tablist" aria-label="${esc(tr('lang'))}"><button type="button" role="tab" data-wn="mltab" data-l="en" aria-selected="${f.ml === 'en'}">English <span class="muted">${f.en.t ? '' : esc(tr('empty'))}</span></button><button type="button" role="tab" data-wn="mltab" data-l="ko" aria-selected="${f.ml === 'ko'}" lang="ko">한국어 <span class="muted">${f.ko.t ? '' : esc(tr('empty'))}</span></button></div>
          <div class="wn-write" role="tabpanel"><label for="m-title" class="sr-only">${esc(tr('msgTitle'))}</label><input type="text" id="m-title" maxlength="${TITLE_MAX}" value="${esc(m.t)}" placeholder="${esc(tr('msgTitle'))}" data-wn="field" data-f="t" lang="${f.ml}" autocomplete="off" aria-describedby="m-title-c"><div class="wn-count" id="m-title-c">${m.t.length} / ${TITLE_MAX}</div>
            <label for="m-body" class="sr-only">${esc(tr('msgBody'))}</label><textarea id="m-body" maxlength="${BODY_MAX}" placeholder="${esc(tr('msgBody'))}" data-wn="field" data-f="b" lang="${f.ml}" aria-describedby="m-body-c">${esc(m.b)}</textarea><div class="wn-count" id="m-body-c">${m.b.length} / ${BODY_MAX}</div></div>
          <p class="wn-help">${esc(tr('krHelp'))}</p>
          <div class="wn-field"><label for="m-link">${esc(tr('link'))}</label><select class="wn-fl${f.link ? ' on' : ''}" id="m-link" data-wn="link">${optionsHtml(links, f.link)}</select></div></div>
        <div class="wn-sec"><h3 id="when-h">${esc(tr('when'))}</h3><div class="wn-seg" role="group" aria-labelledby="when-h"><button type="button" data-wn="when" data-w="now" aria-pressed="${f.when === 'now'}">${esc(tr('now'))}</button><button type="button" data-wn="when" data-w="later" aria-pressed="${f.when === 'later'}">${esc(tr('schedule'))}</button></div>
          ${f.when === 'later' ? `<div class="wn-field" style="max-width:280px"><label for="m-at">${esc(tr('dateTime'))}</label><input type="datetime-local" id="m-at" value="${esc(f.at)}" data-wn="at"></div>` : ''}</div>`}
        <p class="wn-help" id="wn-caps">${esc(staff ? tr('capStaff') : '')}</p>
        <div class="wn-callout ok" id="wn-ok" hidden></div>
        <div class="wn-actionbar"><button type="button" class="wb-btn wn-primary" id="wn-send" data-wn="send">${esc(staff ? tr('createStaff') : tr('send'))}</button>
          ${staff ? '' : `<button type="button" class="wb-btn" data-wn="test">${esc(tr('test'))}</button>`}</div>
        ${staff ? '' : `<p class="wn-help">${esc(tr('noDraft'))}</p>`}
      </form>
      ${staff ? '' : `<aside class="wn-preview" aria-labelledby="pv-h"><h3 id="pv-h">${esc(tr('previewH'))}</h3><div class="wn-seg" role="group" aria-label="${esc(tr('previewH'))}"><button type="button" data-wn="pv" data-v="bell" aria-pressed="${U.pv !== 'mail'}">${esc(tr('pvBell'))}</button><button type="button" data-wn="pv" data-v="mail" aria-pressed="${U.pv === 'mail'}">${esc(tr('pvMail'))}</button></div><div id="wn-pvbox">${previewHtml(f, U.pv)}</div></aside>`}</div>`;
  }
  async function renderCompose(view, mine, keep) {
    if (!U.form || !keep) U.form = newForm();
    view.innerHTML = frame('new', `<p>${link('#/website/notifications', tr('back'))}</p><h2>${esc(tr('newN'))}</h2>${skel()}`);
    await campaignList();
    if (!view.isConnected || K.S.seq !== mine) return;
    paintCompose(view, mine);
  }
  function paintCompose(view, mine) {
    const wrap = view.querySelector('.wn');
    wrap.innerHTML = nav('new') + '<div class="wn-live sr-only" role="status" aria-live="polite"></div>' + `<p>${link('#/website/notifications', tr('back'))}</p><h2>${esc(tr('newN'))}</h2>` + composeHtml(U.form);
    wire(view, mine, { compose: true });
  }
  function showErrors(view, errs) {
    const box = view.querySelector('#wn-errs');
    box.hidden = false;
    box.innerHTML = `<div>${esc(tr('errsHead'))}</div><ul>${errs.map((e) => `<li>${esc(tr(e[0]))}</li>`).join('')}</ul>`;
    view.querySelectorAll('[aria-invalid]').forEach((x) => x.removeAttribute('aria-invalid'));
    const first = view.querySelector('#' + errs[0][1]);
    errs.forEach((e) => { const el = view.querySelector('#' + e[1]); if (el) el.setAttribute('aria-invalid', 'true'); });
    (first || box).focus();
  }
  async function trySend(view, mine) {
    const f = U.form;
    const errs = validate(f);
    if (errs.length) return showErrors(view, errs);
    view.querySelector('#wn-errs').hidden = true;
    const btn = view.querySelector('#wn-send'); btn.disabled = true;
    const ok = view.querySelector('#wn-ok');
    try {
      if (f.aud === 'staff') {
        const r = await post('notices', Object.assign({ action: 'staff-create', title: f.en.t.trim() }, f.en.b.trim() ? { message: f.en.b.trim() } : {}, ID_RE.test(f.camp) ? { campaignId: f.camp } : {}, f.dueDate ? { dueDate: f.dueDate } : {}));
        if (!r.ok) { showErrors(view, [[ 'eEnT', 'm-title' ]]); view.querySelector('#wn-errs').innerHTML = `<div>${esc(sendFailMsg(r.error))}</div>`; return; }
        ok.hidden = false; ok.innerHTML = `${esc(tr('staffAdded'))}. ${link('#/website/notifications/staff', tr('staffInbox'), 'wn-a')}`; say(view, tr('staffAdded'));
        U.form = newForm(); return;
      }
      view.querySelector('#wn-caps').textContent = tr('checking');
      const pv = await post('notices', buildBody(f, { action: 'preview' }));
      if (!pv.ok) { view.querySelector('#wn-caps').textContent = ''; const box = view.querySelector('#wn-errs'); box.hidden = false; box.textContent = sendFailMsg(pv.error); box.focus(); return; }
      view.querySelector('#wn-caps').textContent = capsText(pv);
      if (pv.caps.wouldExceed && f.when === 'now') { const box = view.querySelector('#wn-errs'); box.hidden = false; box.textContent = tr('capWould'); box.focus(); return; }
      const who = tr('peopleN', { n: num(pv.count) });
      const em = f.email ? (pv.email.mode === 'live' ? tr('emailLive', { n: pv.email.eligible, a: pv.email.skippedNoOptIn, b: pv.email.skippedNoEmail }) : tr('emailDry')) : tr('emailNone');
      confirmDialog(view, {
        title: tr('confirmH', { who }),
        lines: [[tr('cAud'), (f.aud === 'campaign' ? campTitle(f.camp) : tr('allCreators')) + ' · ' + (U.lang === 'ko' ? num(pv.count) + '명' : num(pv.count))], [tr('cType'), tr(pv.category === 'service' ? 'typeService' : 'typePromo')],
          [tr('cChannel'), tr(channelKey({ bell: f.bell, email: f.email }))], ['', em],
          [tr('cWhen'), f.when === 'later' ? fmtAt(atToIso(f.at)) : tr('cNow')], [tr('cLang'), f.ko.t.trim() ? tr('langBoth') : tr('langEn')]],
        yes: tr('sendTo', { n: who }), no: tr('keep'),
        onYes: async () => {
          btn.disabled = true;
          const r = await post('notices', buildBody(f, { action: 'send', requestId: requestId(), confirmCount: pv.count }));
          btn.disabled = false;
          const box = view.querySelector('#wn-errs');
          if (!r.ok) { box.hidden = false; box.textContent = sendFailMsg(r.error); box.focus(); return; }
          box.hidden = true; ok.hidden = false;
          const text = r.duplicate ? tr('sentDup') : r.state === 'scheduled' ? tr('schedOk', { at: fmtAt(r.scheduledFor), who }) : tr('sentOk', { who, bell: num(r.bell), mail: num(r.emailQueued) });
          ok.innerHTML = `${esc(text)} ${r.noticeId ? link('#/website/notifications/n-' + r.noticeId, tr('viewRead'), 'wn-a') : ''}`;
          say(view, text);
        }
      });
    } finally { if (view.isConnected) btn.disabled = false; }
  }
  const capsText = (pv) => (pv.audience === 'all_creators'
    ? tr('capWide', { max: pv.caps.creatorWidePerDay, used: pv.caps.creatorWideToday, mail: pv.caps.emailPerCreatorPerDay }) : '');
  async function trySendTest(view) {
    const f = U.form;
    if (!f.en.t.trim() || !f.en.b.trim()) return say(view, tr('testNeed')), showErrors(view, [!f.en.t.trim() ? ['eEnT', 'm-title'] : ['eEnB', 'm-body']]);
    const b = buildBody(f, { action: 'send-test' });
    const r = await post('notices', { action: 'send-test', title: b.title, message: b.message, titleKo: b.titleKo, messageKo: b.messageKo, link: b.link, kind: f.kind });
    const ok = view.querySelector('#wn-ok'); ok.hidden = false;
    ok.textContent = r.ok && r.sent ? tr('testOk') : tr('testFail', { r: r.ok ? r.reason || 'error' : r.error || 'error' });
    say(view, ok.textContent);
  }

  /* ---------------------------------------------------------------- staff inbox */
  async function renderStaff(view, mine) {
    view.innerHTML = frame('staff', `<div class="wn-head"><h2>${esc(tr('staffInbox'))}</h2></div>${skel()}`);
    const S = U.staff;
    const [, res] = await Promise.all([campaignList(), post('notices', Object.assign({ action: 'staff-list', state: S.state }, S.camp ? { campaignId: S.camp } : {}))]);
    if (!view.isConnected || K.S.seq !== mine) return;
    const wrap = view.querySelector('.wn');
    const head = `<div class="wn-head"><div><h2>${esc(tr('staffInbox'))}</h2>${res.ok ? `<p class="wn-lead">${esc(tr('staffLead', { open: res.openCount, un: res.unreadForYou }))}</p>` : ''}</div><div class="wn-acts">${link('#/website/notifications/new', tr('staffNew'), 'wb-btn wn-primary')}</div></div>`;
    let body;
    if (!res.ok) body = errBox(res, true);
    else {
      const camps = [['', tr('all')]].concat((U.campaigns || []).map((c) => [c.id, c.title]));
      const tool = `<div class="wn-tool"><select class="wn-fl${S.camp ? ' on' : ''}" data-wn="scamp" aria-label="${esc(tr('campaign'))}">${camps.map(([v, l]) => `<option value="${esc(v)}"${v === S.camp ? ' selected' : ''}>${esc(tr('fCamp') + l)}</option>`).join('')}</select>
        <div class="wn-seg" role="group" aria-label="${esc(tr('status'))}">${['open', 'done', 'all'].map((s) => `<button type="button" data-wn="sstate" data-s="${s}" aria-pressed="${S.state === s}">${esc(s === 'open' ? tr('sOpen') : s === 'done' ? tr('sDone') : tr('all'))}</button>`).join('')}</div>
        <button type="button" class="wb-btn" data-wn="readall" style="margin-left:auto">${esc(tr('markAllRead'))}</button></div>`;
      const items = res.items.map((x) => `<li class="${x.read ? '' : 'unread '}${x.done ? 'done' : ''}" data-id="${esc(x.id)}"><label class="wn-ck"><input type="checkbox" data-wn="done" data-id="${esc(x.id)}"${x.done ? ' checked' : ''} aria-label="${esc(tr('markDone') + ': ' + x.title)}"></label>
        <div class="wn-tx"><span class="wn-ti">${x.read ? '' : `<span class="sr-only">${esc(tr('unreadAria'))}</span>`}<i class="wn-ud${x.read ? ' off' : ''}" aria-hidden="true"></i>${esc(x.title)}</span>
          ${x.message ? `<span class="wn-bd">${esc(x.message)}</span>` : ''}
          <span class="wn-mt">${esc([x.campaignId ? campTitle(x.campaignId) : '', tr('createdBy') + x.createdBy + ' (' + fmtShort(x.createdAt) + ')', x.dueDate ? tr('dueOn') + dueFmt(x.dueDate) : ''].filter(Boolean).join(' · '))}</span>
          ${x.done ? `<span class="wn-dn">${esc(tr('doneBy') + (x.doneBy || '-') + ' (' + fmtShort(x.doneAt) + ')')}</span>` : ''}
          <span class="wn-rowacts">${x.read ? '' : `<button type="button" class="wb-btn xs" data-wn="markread" data-id="${esc(x.id)}">${esc(tr('markRead'))}</button>`}<button type="button" class="wb-btn xs" data-wn="readers" data-id="${esc(x.id)}">${esc(tr('whoUnread'))}</button></span>
          <span class="wn-readers" data-for="${esc(x.id)}" hidden></span></div></li>`).join('');
      const none = S.state === 'open' && !S.camp ? `<div class="wn-state"><h3>${esc(tr('emptyStaff'))}</h3><p>${esc(tr('emptyStaffHelp'))}</p></div>` : `<div class="wn-state"><h3>${esc(tr('nothing'))}</h3><p>${esc(tr('nothingHelp'))}</p></div>`;
      body = tool + (res.items.length ? `<ul class="wn-stafflist">${items}</ul>` : none);
    }
    wrap.innerHTML = nav('staff') + '<div class="wn-live sr-only" role="status" aria-live="polite"></div>' + head + body;
    wire(view, mine, { staff: true });
  }

  /* ---------------------------------------------------------------- rules */
  function renderRules(view) {
    const rows = [['rV3', 'rVWho', true, true], ['rV2', 'rVWho', true, true], ['rV1', 'rVWho', true, false], ['rU7', 'rUWho', true, true]];
    view.innerHTML = frame('rules', `<h2>${esc(tr('rules'))}</h2><p class="wn-lead">${esc(tr('rulesLead'))}</p>
      <div class="wb-tbl-wrap"><table class="wn-tbl"><thead><tr><th scope="col">${esc(tr('rWhen'))}</th><th scope="col">${esc(tr('rWho'))}</th><th scope="col">${esc(tr('rBell'))}</th><th scope="col">${esc(tr('rMail'))}</th></tr></thead>
      <tbody>${rows.map((r) => `<tr class="row"><td>${esc(tr(r[0]))}</td><td>${esc(tr(r[1]))}</td><td>${esc(tr('yes'))}</td><td>${esc(r[3] ? tr('yes') : tr('rV1Mail'))}</td></tr>`).join('')}</tbody></table></div>
      <p class="wn-help">${esc(tr('rNotes'))}</p><p class="wn-help">${esc(tr('honesty'))}</p>`);
  }

  /* ---------------------------------------------------------------- events */
  function wire(view, mine0, ctx0) {
    const wrap = view.querySelector('.wn');
    /* the same element is redrawn many times: listeners are added once and read the current screen */
    wrap._wn = { mine: mine0, ctx: ctx0 };
    if (wrap._wired) return;
    wrap._wired = true;
    const cur = () => wrap._wn;
    const again = () => { const { mine, ctx } = cur(); if (ctx.result) return paintResult(view, mine); if (ctx.staff) return renderStaff(view, mine); if (ctx.id) return renderDetail(view, mine, ctx.id); return renderList(view, mine, ctx.page || 1); };
    const rerender = () => (cur().ctx.result ? paintResult(view, cur().mine) : cur().ctx.compose ? paintCompose(view, cur().mine) : again());
    const F = () => U.form;
    wrap.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-wn]'); if (!b || b.tagName === 'SELECT' || b.tagName === 'INPUT' || b.tagName === 'TEXTAREA') return;
      const a = b.dataset.wn, { mine, ctx } = cur();
      if (a === 'lang') { U.lang = b.dataset.l; return rerender(); }
      if (a === 'retry') return again();
      if (a === 'clear') { U.filters = { camp: '', aud: '', ch: '', date: '', st: '' }; return renderList(view, mine, 1); }
      if (a === 'page') return renderList(view, mine, Number(b.dataset.p) || 1);
      if (a === 'dtab') return renderDetail(view, mine, ctx.id, b.dataset.t);
      if (a === 'cancel-notice') {
        return confirmDialog(view, { title: tr('cancelAsk'), lines: [], yes: tr('cancelN'), no: tr('keepSched'), onYes: async () => {
          const r = await post('notices', { action: 'cancel', noticeId: b.dataset.id });
          if (!r.ok) return say(view, sendFailMsg(r.error));
          say(view, tr('cancelled')); renderDetail(view, mine, ctx.id);
        } });
      }
      if (a === 'mltab') { F().ml = b.dataset.l; return paintCompose(view, mine); }
      if (a === 'when') { F().when = b.dataset.w; return paintCompose(view, mine); }
      if (a === 'pv') { U.pv = b.dataset.v; const bx = view.querySelector('#wn-pvbox'); view.querySelectorAll('[data-wn="pv"]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); bx.innerHTML = previewHtml(F(), U.pv); return undefined; }
      if (a === 'send') return trySend(view, mine);
      if (a === 'test') return trySendTest(view);
      if (a === 'sstate') { U.staff.state = b.dataset.s; return renderStaff(view, mine); }
      if (a === 'readall') { const r = await post('notices', { action: 'staff-read' }); say(view, r.ok ? tr('allMarked') : r.error); return renderStaff(view, mine); }
      if (a === 'markread') { await post('notices', { action: 'staff-read', id: b.dataset.id }); return renderStaff(view, mine); }
      if (a === 'readers') {
        const box = wrap.querySelector(`.wn-readers[data-for="${b.dataset.id}"]`);
        const r = await post('notices', { action: 'staff-readers', id: b.dataset.id });
        box.hidden = false; box.textContent = r.ok ? (r.unread.length ? tr('unreadStaff') + r.unread.join(', ') : tr('allRead')) : r.error;
      }
      return undefined;
    });
    wrap.addEventListener('change', async (e) => {
      const t = e.target, a = t.dataset && t.dataset.wn, { mine } = cur();
      if (t.name === 'aud') { const f = F(); f.aud = t.value; if (f.aud !== 'campaign' && f.kind === 'update') f.kind = 'announcement'; if (f.aud === 'staff') f.bell = true; return paintCompose(view, mine); }
      if (t.name === 'kind') { F().kind = t.value; return paintCompose(view, mine); }
      if (a === 'camp') { F().camp = t.value; return paintCompose(view, mine); }
      if (t.id === 'c-camp-s') { F().camp = t.value; return undefined; }
      if (a === 'status') { const f = F(); f.statuses = Array.from(wrap.querySelectorAll('[data-wn="status"]:checked')).map((x) => x.value); return undefined; }
      if (a === 'ch') { F()[t.dataset.c] = t.checked; const v = view.querySelector('#wn-pvbox'); if (v) v.innerHTML = previewHtml(F(), U.pv); return undefined; }
      if (a === 'link') { F().link = t.value; return undefined; }
      if (a === 'at') { F().at = t.value; return undefined; }
      if (a === 'due') { F().dueDate = t.value; return undefined; }
      if (a === 'filter') { U.filters[t.dataset.key] = t.value; return renderList(view, mine, 1); }
      if (a === 'scamp') { U.staff.camp = t.value; return renderStaff(view, mine); }
      if (a === 'done') {
        const r = await post('notices', { action: 'staff-done', id: t.dataset.id, done: t.checked });
        if (!r.ok) { t.checked = !t.checked; return say(view, r.error); }
        say(view, t.checked ? tr('markedDone', { who: r.doneBy || '' }) : tr('reopened'));
        return renderStaff(view, mine);
      }
      return undefined;
    });
    wrap.addEventListener('input', (e) => {
      const t = e.target; if (!t.dataset || t.dataset.wn !== 'field') return;
      const f = F(), key = t.dataset.f;
      f[f.aud === 'staff' ? 'en' : f.ml][key] = t.value;
      t.removeAttribute('aria-invalid');
      const c = view.querySelector(key === 't' ? '#m-title-c' : '#m-body-c'); if (c) c.textContent = t.value.length + ' / ' + (key === 't' ? TITLE_MAX : BODY_MAX);
      const v = view.querySelector('#wn-pvbox'); if (v && f.aud !== 'staff') v.innerHTML = previewHtml(f, U.pv);
    });
  }

  /* ---------------------------------------------------------------- entry */
  /* ---- application results: pick campaign + result, see the exact text and the count, then confirm ---- */
  const resState = () => (U.res = U.res || { camp: '', result: 'not_selected', reason: '', email: true });
  async function renderResult(view, mine) {
    view.innerHTML = frame('result', `<h2>${esc(tr('resH'))}</h2>${skel()}`);
    await campaignList();
    if (!view.isConnected || K.S.seq !== mine) return;
    paintResult(view, mine);
  }
  function paintResult(view, mine) {
    const s = resState(), wrap = view.querySelector('.wn');
    const rad = (v, label) => `<label class="wn-rr"><input type="radio" name="res" value="${v}"${s.result === v ? ' checked' : ''}><span>${esc(label)}</span></label>`;
    wrap.innerHTML = nav('result') + '<div class="wn-live sr-only" role="status" aria-live="polite"></div>' + `<h2>${esc(tr('resH'))}</h2><p class="wn-help">${esc(tr('resLead'))}</p>
      <div class="wn-field"><label for="r-camp">${esc(tr('campaign'))}</label><select class="wn-fl on" id="r-camp"><option value="">${esc(tr('resPick'))}</option>${optionsHtml((U.campaigns || []).map((c) => [c.id, c.title]), s.camp)}</select></div>
      <fieldset class="wn-fs"><legend>${esc(tr('cType'))}</legend>${rad('not_selected', tr('resNot'))}${rad('selected', tr('resSel'))}</fieldset>
      <p class="wn-help"><b>${esc(tr('resWho'))}:</b> ${esc(tr(s.result === 'selected' ? 'resSelWho' : 'resNotWho'))}</p>
      <div class="wn-field"><label for="r-reason">${esc(tr('resReason'))}</label><input type="text" id="r-reason" maxlength="80" value="${esc(s.reason)}" autocomplete="off"><p class="wn-help">${esc(tr('resReasonH'))}</p></div>
      <label class="wn-rr"><input type="checkbox" id="r-email"${s.email ? ' checked' : ''}><span>${esc(tr('resEmailNote'))}</span></label>
      <div class="wb-note bad" id="r-err" role="alert" tabindex="-1" hidden></div><div class="wb-note" id="r-ok" role="status" hidden></div>
      <p><button type="button" class="wb-btn primary" id="r-go">${esc(tr('resPreview'))}</button></p>`;
    wire(view, mine, { result: true });
    const err = (m) => { const b = wrap.querySelector('#r-err'); b.hidden = !m; b.textContent = m || ''; if (m) b.focus(); };
    wrap.querySelector('#r-camp').addEventListener('change', (e) => { s.camp = e.target.value; });
    wrap.querySelectorAll('input[name=res]').forEach((i) => i.addEventListener('change', (e) => { s.result = e.target.value; paintResult(view, mine); }));
    wrap.querySelector('#r-reason').addEventListener('input', (e) => { s.reason = e.target.value.slice(0, 80); });
    wrap.querySelector('#r-email').addEventListener('change', (e) => { s.email = e.target.checked; });
    wrap.querySelector('#r-go').addEventListener('click', async () => {
      if (!ID_RE.test(s.camp)) return err(tr('resPick'));
      err('');
      const body = { kind: 'application_result', result: s.result, audience: { type: 'campaign', campaignId: s.camp }, channels: { bell: true, email: s.email }, reason: s.reason.trim() || undefined };
      const btn = wrap.querySelector('#r-go'); btn.disabled = true;
      try {
        const pv = await post('notices', Object.assign({ action: 'preview' }, body));
        if (!pv.ok) return err(sendFailMsg(pv.error));
        if (!pv.count) return err(tr('resNobody'));
        const who = tr('peopleN', { n: num(pv.count) });
        const em = s.email ? (pv.email.mode === 'live' ? tr('emailLive', { n: pv.email.eligible, a: pv.email.skippedNoOptIn, b: pv.email.skippedNoEmail }) : tr('emailDry')) : tr('emailNone');
        const t = pv.text || {};
        confirmDialog(view, {
          title: tr('confirmH', { who }),
          lines: [[tr('cAud'), campTitle(s.camp) + ' · ' + (U.lang === 'ko' ? num(pv.count) + '명' : num(pv.count))], [tr('cType'), tr('typeService')], [tr('resStatus'), (pv.statuses || []).map((x) => tr('st_' + x)).join(', ')], [tr('cChannel'), tr(channelKey({ bell: true, email: s.email }))], ['', em],
            [tr('resEn'), (t.title || '') + ' / ' + (t.message || '')], [tr('resKo'), (t.titleKo || '') + ' / ' + (t.messageKo || '')]],
          yes: tr('sendTo', { n: who }), no: tr('keep'),
          onYes: async () => {
            const r = await post('notices', Object.assign({ action: 'send', requestId: requestId(), confirmCount: pv.count }, body));
            if (!r.ok) return err(sendFailMsg(r.error));
            const ok = wrap.querySelector('#r-ok'); ok.hidden = false;
            const msg = r.duplicate ? tr('sentDup') : tr('sentOk', { who, bell: num(r.bell), mail: num(r.emailQueued) });
            ok.innerHTML = `${esc(msg)} ${r.noticeId ? link('#/website/notifications/n-' + r.noticeId, tr('viewRead'), 'wn-a') : ''}`;
            say(view, msg);
          }
        });
      } finally { if (view.isConnected) btn.disabled = false; }
    });
  }

  function render(view, tab) {
    const mine = K.S.seq;
    if (!tab) return renderList(view, mine, 1);
    if (tab === 'new') return renderCompose(view, mine, false);
    if (tab === 'staff') return renderStaff(view, mine);
    if (tab === 'rules') return renderRules(view);
    if (tab === 'result') return renderResult(view, mine);
    const m = /^n-([a-f0-9]{24})$/.exec(tab);
    if (m) return renderDetail(view, mine, m[1]);
    return renderList(view, mine, 1);
  }

  const api = { render, _t: { sendFailMsg, dueFmt, T, tr, fmtAt, fmtShort, atToIso, buildBody, validate, newForm, requestId, matches, channelKey, audKey, typeKey, readCell, statusCell, listRows, composeHtml, previewHtml, setLang: (l) => { U.lang = l; }, state: U } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebsiteNotifications = api;
})(typeof window !== 'undefined' ? window : globalThis);
