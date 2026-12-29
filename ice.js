/*!
 * ice.js — كل إعدادات الشبكة في مكان واحد.
 *
 * STUN بيعرّف كل جهاز عنوانه العام، وTURN بيمرر الصوت والرسائل لما الاتصال
 * المباشر يفشل (شبكات الموبايل في مصر غالبًا CGNAT، فالمسار المباشر بيفشل).
 * عشان تبدّل السيرفر: غيّر القيم تحت وبس.
 *
 * السيرفر الحالي مجاني ومن غير حساب. اتأكدت منه بطلب TURN Allocate حقيقي
 * (UDP 3478) ورد بـ relay address. لو وقف في يوم، بدّل هنا وخلاص.
 */

export const TURN = {
  urls: [
    'turn:turn.evan-brass.net:3478',
    'turn:turn.evan-brass.net:3478?transport=tcp',
    'turns:turn.evan-brass.net:443?transport=tcp',
  ],
  username: 'user',
  credential: 'password',
};

export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
  TURN,
];

/* نص واحد للرسالة اللي بتظهر لما الاتصال يفشل */
export const NETWORK_HINT = 'مش قادر أوصل، جرّب شبكة تانية';
