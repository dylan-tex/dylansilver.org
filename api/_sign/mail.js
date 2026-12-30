// Emails for the signing pages. Same IONOS mailbox as the contact form.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { isLocal } from './store.js';
import { CODE_MINUTES } from './security.js';

let transporter;
const smtp = () => (transporter ||= nodemailer.createTransport({
  host: 'smtp.ionos.com',
  port: 587,
  secure: false,
  requireTLS: true,
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASSWORD },
}));

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const FOOTER = 'Sent with Dotted Line (a Dylan Silver service), dylansilver.org';
const DOTS = Array.from({ length: 12 }, (_, i) =>
  `<span style="color:${['#ffc93c', '#ff7a59', '#ff5fa2', '#a78bfa', '#4cc3ff', '#3ddc97'][i % 6]}">&bull;</span>`).join('');
let localCount = 0;
// Returns true if the mail server took it. Never throws: the contract is
// already saved by then, and the admin page shows what did not go out.
async function send({ to, subject, lines, button, code, attachments = [] }) {
  const text = [...lines, code && `Code: ${code}`, button && `${button.label}: ${button.url}`, FOOTER].filter(Boolean).join('\n\n');
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;color:#2c3e50;font-size:16px;line-height:1.55">
${lines.map((l) => `<p style="margin:0 0 16px">${esc(l)}</p>`).join('\n')}
${code ? `<p style="margin:0 0 16px;font-size:32px;font-weight:700;letter-spacing:6px;color:#1a1a1a">${esc(code)}</p>` : ''}
${button ? `<p style="margin:24px 0"><a href="${esc(button.url)}" style="background:#0066cc;color:#fff;text-decoration:none;padding:13px 22px;border-radius:6px;font-weight:600;display:inline-block">${esc(button.label)}</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#666">If the button does not work, copy this into your browser:<br>${esc(button.url)}</p>` : ''}
<p style="margin:28px 0 0;font-size:20px;line-height:1;letter-spacing:5px" aria-hidden="true">${DOTS}</p>
<p style="margin:8px 0 0;font-size:13px;color:#666">${FOOTER}</p>
</div>`;
  try {
    if (isLocal()) {
      const dir = join(process.env.SIGN_DEV_DIR, 'mail');
      await mkdir(dir, { recursive: true });
      const name = `${Date.now()}-${String((localCount += 1)).padStart(3, '0')}`;
      if (process.env.SIGN_DEV_MAIL_FAILS === to) throw new Error('pretend mail failure');
      for (const [i, a] of attachments.entries()) await writeFile(join(dir, `${name}-${i}.pdf`), a.content);
      await writeFile(join(dir, `${name}.json`), JSON.stringify({ to, subject, text, html, code, url: button?.url, attachments: attachments.map((a) => a.filename) }, null, 1));
      return true;
    }
    await smtp().sendMail({
      from: { name: 'Dylan Silver', address: process.env.EMAIL_USER },
      to: { name: '', address: to },
      subject: subject.replace(/[\r\n]+/g, ' '),
      text,
      html,
      attachments,
    });
    return true;
  } catch (error) {
    console.error('sign: email not sent:', error.code || error.message);
    return false;
  }
}

export const mailCode = (to, code, what) => send({
  to,
  subject: `${code} is your code to ${what}`,
  lines: [`Here is your code to ${what}. It works for ${CODE_MINUTES} minutes.`, 'If you did not ask for this, you can ignore this email. Do not share the code with anyone.'],
  code,
});

export const mailInvite = (record, role, url, until) => {
  const me = record.signers[role];
  const them = record.signers[role === 'owner' ? 'other' : 'owner'];
  return send({
    to: me.email,
    subject: `Please sign: ${record.title}`,
    lines: [
      `Hi ${me.name},`,
      role === 'owner' ? `"${record.title}" is ready for you to sign. ${them.name} got a link too.` : `${them.name} sent you "${record.title}" to read and sign.`,
      `Use the button below, then enter the code we email you. The link is only for you and works until ${until}.`,
      `You can also sign in any time at dylansilver.org/sign with ${me.email}.`,
    ],
    button: { label: 'Read and sign', url },
  });
};

export const mailYourTurn = (record, url) => send({
  to: record.signers.owner.email,
  subject: `${record.signers.other.name} signed: ${record.title}`,
  lines: [`${record.signers.other.name} signed "${record.title}". It is waiting for your signature.`],
  button: { label: 'Read and sign', url },
});

export const mailViewed = (record, url) => {
  const { owner, other } = record.signers;
  const n = record.viewCount;
  return send({
    to: owner.email,
    subject: `${other.name} viewed: ${record.title}`,
    lines: [
      `${other.name} just opened "${record.title}".`,
      n === 1 ? 'This is their first visit.' : `This is visit number ${n}.`,
      other.signedAt ? 'They have already signed it.' : 'They have not signed it yet.',
    ],
    button: { label: 'See your contracts', url },
  });
};

export const mailDeclined = (record) => send({
  to: record.signers.owner.email,
  subject: `${record.signers.other.name} declined: ${record.title}`,
  lines: [`${record.signers.other.name} chose not to sign "${record.title}".`, record.declineReason ? `Their reason: ${record.declineReason}` : 'They did not give a reason.'],
});

export const mailCanceled = (record) => send({
  to: record.signers.other.email,
  subject: `Canceled: ${record.title}`,
  lines: [`Hi ${record.signers.other.name},`, `${record.signers.owner.name} canceled "${record.title}". The signing link no longer works and there is nothing you need to do.`],
});

export const mailFinished = (record, role, filename, content) => send({
  to: record.signers[role].email,
  subject: `Signed by everyone: ${record.title}`,
  lines: [`Hi ${record.signers[role].name},`, `"${record.title}" is signed by everyone. Your copy is attached. The last page shows who signed and when.`, 'Please keep it somewhere safe.'],
  attachments: [{ filename, content, contentType: 'application/pdf' }],
});
