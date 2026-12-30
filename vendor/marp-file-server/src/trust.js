/**
 * Trusting a MARP whose certificate no public authority vouches for.
 *
 * A MARP on a bare IP address makes its own certificate. As a GPU worker does, this file server
 * remembers it the first time they talk and trusts only that one from then on. A MARP that has
 * changed its certificate is refused until somebody says to trust it again, because that is
 * also what somebody pretending to be it would look like.
 *
 * @module trust
 */

import tls from 'node:tls';

/**
 * The certificate to remember for an address: null when none is needed.
 *
 * @param {string} address
 * @returns {Promise<string|null>} In PEM form.
 */
export function certificateOf(address) {
  const { protocol, hostname, port } = new URL(address);
  if (protocol !== 'https:') return Promise.resolve(null);
  const host = hostname.replace(/^\[|\]$/g, '');
  return new Promise((done, failed) => {
    const socket = tls.connect({ host, port: Number(port) || 443, rejectUnauthorized: false, ...(/[a-z]/i.test(host) && !host.includes(':') ? { servername: host } : {}), timeout: 10_000 }, () => {
      const { raw } = socket.getPeerCertificate();
      const known = socket.authorized;
      socket.destroy();
      done(known ? null : toPem(raw));
    });
    socket.once('timeout', () => socket.destroy(new Error('no answer')));
    socket.once('error', failed);
  });
}

export const toPem = (raw) => `-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

/** What an https request needs to trust the public authorities and one remembered certificate. */
export function trusting(certificate) {
  if (!certificate) return {};
  // It is known by itself, so whatever name or address it was made for does not matter.
  return { ca: [...tls.rootCertificates, certificate], allowPartialTrustChain: true, checkServerIdentity: (host, sent) => (toPem(sent.raw) === certificate ? undefined : tls.checkServerIdentity(host, sent)) };
}
