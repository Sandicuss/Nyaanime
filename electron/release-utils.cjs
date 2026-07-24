function decodeXmlEntities(value) {
  return String(value ?? "").replace(
    /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi,
    (entity, decimal, hexadecimal, named) => {
      if (decimal) {
        return String.fromCodePoint(Number(decimal));
      }

      if (hexadecimal) {
        return String.fromCodePoint(parseInt(hexadecimal, 16));
      }

      return (
        {
          amp: "&",
          apos: "'",
          gt: ">",
          lt: "<",
          quot: '"',
        }[named.toLowerCase()] ?? entity
      );
    },
  );
}

function readXmlTag(xml, tagName) {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = xml.match(
    new RegExp(
      `<${escapedTagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapedTagName}>`,
      "i",
    ),
  );

  if (!match) {
    return "";
  }

  const value = match[1]
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/i, "$1")
    .trim();

  return decodeXmlEntities(value);
}

function parseInteger(value) {
  const number = Number.parseInt(String(value ?? "").replaceAll(",", ""), 10);

  return Number.isFinite(number) && number >= 0 ? number : null;
}

function parseSizeBytes(value) {
  const match = String(value ?? "")
    .trim()
    .match(/^([\d,.]+)\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB|TB)$/i);

  if (!match) {
    return null;
  }

  const amount = Number(match[1].replaceAll(",", ""));
  const unit = match[2].toUpperCase();
  const powers = {
    B: 0,
    GIB: 3,
    GB: 3,
    KIB: 1,
    KB: 1,
    MIB: 2,
    MB: 2,
    TIB: 4,
    TB: 4,
  };

  return Number.isFinite(amount)
    ? Math.round(amount * 1024 ** powers[unit])
    : null;
}

function createMagnet(infoHash, title) {
  if (!/^[a-f0-9]{40}$/i.test(infoHash)) {
    return null;
  }

  const params = new URLSearchParams({
    dn: title,
    xt: `urn:btih:${infoHash.toLowerCase()}`,
  });

  return `magnet:?${params.toString()}`;
}

function createVerifiedLiveStats(trackerResult, checkedAt = Date.now()) {
  return {
    checkedAt,
    liveLeechers: parseInteger(trackerResult?.leechers) ?? 0,
    liveSeeders: parseInteger(trackerResult?.seeders) ?? 0,
  };
}

function parseNyaaRss(xml) {
  const itemMatches = String(xml ?? "").match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi);

  if (!itemMatches) {
    return [];
  }

  return itemMatches.flatMap((item) => {
    const title = readXmlTag(item, "title");
    const infoHash = readXmlTag(item, "nyaa:infoHash").toLowerCase();
    const magnet = createMagnet(infoHash, title);

    if (!title || !magnet) {
      return [];
    }

    const torrentUrl = readXmlTag(item, "link");
    const publishedAt = readXmlTag(item, "pubDate");

    return [
      {
        downloads: parseInteger(readXmlTag(item, "nyaa:downloads")),
        fallbackMatch: true,
        fallbackSource: "Nyaa RSS",
        id: `nyaa-${infoHash}`,
        info_hash: infoHash,
        leechers: parseInteger(readXmlTag(item, "nyaa:leechers")),
        magnet_uri: magnet,
        pubDate: publishedAt || null,
        seeders: parseInteger(readXmlTag(item, "nyaa:seeders")),
        source: "nyaa",
        timestamp: publishedAt || null,
        title,
        torrent_downloaded_count: parseInteger(
          readXmlTag(item, "nyaa:downloads"),
        ),
        torrent_url: /^https:\/\/nyaa\.si\/download\//i.test(torrentUrl)
          ? torrentUrl
          : null,
        total_size: parseSizeBytes(readXmlTag(item, "nyaa:size")),
      },
    ];
  });
}

module.exports = {
  createVerifiedLiveStats,
  decodeXmlEntities,
  parseNyaaRss,
  parseSizeBytes,
};
