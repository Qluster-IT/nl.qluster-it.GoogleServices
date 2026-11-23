'use strict';

const { XMLParser } = require('fast-xml-parser');
const parser = new XMLParser({
  removeNSPrefix: true, processEntities: false, parseTagValue: false,
  ignoreAttributes: false, attributesGroupName: '$', textNodeName: '_'
});

function soapValues(value) {
  if (Array.isArray(value)) return value.map(soapValues);
  if (!value || typeof value !== 'object') return value;
  const keys = Object.keys(value);
  if (typeof value._ === 'string' && keys.every(key => key === '_' || key === '$')) return value._;
  if (keys.length === 1 && Object.hasOwn(value.$ ?? {}, '@_dt')) return '';
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, key === '$' ? child : soapValues(child)]));
}

function readSoapBody(xml) {
  return soapValues(parser.parse(xml)?.Envelope?.Body);
}

// The renderer's own reason (for example "714: Illegal MIME-type") makes a rejection diagnosable from the log.
function faultDetail(body) {
  const error = body?.Fault?.detail?.UPnPError;
  const code = String(error?.errorCode ?? '').trim();
  if (!/^\d{1,4}$/.test(code)) return '';
  const description = typeof error.errorDescription === 'string'
    ? error.errorDescription.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).trim() : '';
  return `, UPnP ${code}${description ? `: ${description}` : ''}`;
}

function malformedReply(error) {
  return /^HPE_/.test(error?.code ?? '');
}

async function readRequest(request, readErrorBody = true) {
  const read = async () => {
    const response = await request();
    if (!response.ok && !readErrorBody) {
      response.body?.destroy();
      return { response };
    }
    return { response, text: await response.text() };
  };
  try { return await read(); }
  catch (error) {
    if (!malformedReply(error)) throw error;
    return read();
  }
}

module.exports = readSoapBody;
module.exports.malformedReply = malformedReply;
module.exports.faultDetail = faultDetail;
module.exports.readRequest = readRequest;
