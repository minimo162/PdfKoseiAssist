// The standalone report embeds this factory verbatim.
export function createNativePdfEngine() {
  function binary(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return s;
  }
  const bytesOf = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const hex = s => s.replace(/../g, p => String.fromCharCode(parseInt(p, 16)));
  const utf16 = s => new TextDecoder('utf-16be').decode(bytesOf(s));
  class Ref { constructor(id, gen = 0) { this.id = id; this.gen = gen; } }
  class Literal { constructor(value) { this.value = value; } }
  const number = /^[-+]?(?:\d+\.?\d*|\.\d+)$/;
  const delim = /[\0\t\n\f\r ()<>[\]{}/%]/;
  class Reader {
    constructor(s, pos = 0) { this.s = s; this.pos = pos; }
    skip() {
      const { s } = this;
      while (this.pos < s.length) {
        if (s[this.pos] === '%') {
          while (this.pos < s.length && !/[\r\n]/.test(s[this.pos])) this.pos++;
        } else if (/[\0\t\n\f\r ]/.test(s[this.pos])) this.pos++;
        else break;
      }
    }
    token() {
      this.skip();
      const { s, pos } = this;
      if (pos >= s.length) return;
      const c = s[this.pos++];
      if (c === '(') {
        let str = '', level = 1;
        while (level && this.pos < s.length) {
          let a = s[this.pos++];
          if (a === '\\') {
            a = s[this.pos++];
            if (a === '\r' || a === '\n') { if (a === '\r' && s[this.pos] === '\n') this.pos++; continue; }
            if (/[0-7]/.test(a)) {
              while (a.length < 3 && /[0-7]/.test(s[this.pos])) a += s[this.pos++];
              a = String.fromCharCode(parseInt(a, 8) & 255);
            } else a = ({ n:'\n', r:'\r', t:'\t', b:'\b', f:'\f' })[a] ?? a;
          } else if (a === '(') level++;
          else if (a === ')') level--;
          if (level) str += a;
        }
        return new Literal(str);
      }
      if ((c === '<' || c === '>') && s[this.pos] === c) { this.pos++; return c + c; }
      if (c === '<') {
        const end = s.indexOf('>', this.pos);
        if (end < 0) throw Error('PDF hex');
        let raw = s.slice(this.pos, end).replace(/\s/g, '');
        this.pos = end + 1;
        return new Literal(hex(raw.length % 2 ? raw + '0' : raw));
      }
      if (c !== '/' && delim.test(c)) return c;
      while (this.pos < s.length && !delim.test(s[this.pos])) this.pos++;
      const raw = s.slice(pos, this.pos);
      return number.test(raw) ? Number(raw) : raw;
    }
    value(refs = true, depth = 0) {
      if (depth > 100) throw Error('PDF nesting');
      const t = this.token();
      if (t === '<<') {
        const out = Object.create(null);
        for (;;) {
          const key = this.token();
          if (key === '>>') return out;
          if (typeof key !== 'string' || !key.startsWith('/')) throw Error('PDF dictionary at ' + this.pos);
          out[key.slice(1)] = this.value(refs, depth + 1);
        }
      }
      if (t === '[') {
        const out = [];
        for (;;) {
          const v = this.value(refs, depth + 1);
          if (v === ']') return out;
          if (v === undefined) throw Error('PDF array');
          out.push(v);
        }
      }
      if (refs && Number.isInteger(t)) {
        const save = this.pos, g = this.token();
        if (Number.isInteger(g) && this.token() === 'R') return new Ref(t, g);
        this.pos = save;
      }
      return t === 'null' ? null : t;
    }
  }

  function predictor(data, params) {
    const { Predictor:p = 1, Columns:cols = 1, Colors:colors = 1, BitsPerComponent:bits = 8 } = params || {};
    if (p === 1) return data;
    const row = Math.ceil(cols * colors * bits / 8), stride = Math.ceil(colors * bits / 8);
    if (!(row > 0 && stride > 0 && [1,2,4,8,16].includes(bits))) throw Error('PDF predictor');
    if (p === 2) {
      if (data.length % row) throw Error('TIFF row');
      const mask = (1 << bits) - 1;
      for (let r = 0; r < data.length; r += row) {
        const prev = [];
        for (let i = 0; i < cols * colors; i++) {
          const at = r + (i * bits >> 3), shift = 8 - bits - (i * bits % 8);
          const v = bits === 16 ? data[at] * 256 + data[at+1] : data[at] >> shift & mask;
          const next = prev[i % colors] = (v + (prev[i % colors] || 0)) & mask;
          if (bits === 16) { data[at] = next >> 8; data[at+1] = next; }
          else data[at] = (data[at] & ~(mask << shift)) | next << shift;
        }
      }
      return data;
    }
    if (p < 10 || p > 15 || data.length % (row+1)) throw Error('PNG row');
    const out = new Uint8Array(data.length / (row+1) * row);
    for (let i = 0, j = 0; i < data.length;) {
      const type = data[i++];
      if (type > 4) throw Error('PNG predictor');
      for (let x = 0; x < row; x++, j++) {
        const a = x >= stride ? out[j-stride] : 0, b = out[j-row] || 0, c = x >= stride ? out[j-row-stride] || 0 : 0;
        const pa = Math.abs(b-c), pb = Math.abs(a-c), pc = Math.abs(a+b-2*c);
        const pick = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        out[j] = data[i++] + [0,a,b,(a+b)>>1,pick][type];
      }
    }
    return out;
  }
  function ascii85(s) {
    const out = [];
    let word = 0, n = 0;
    function flush() {
      const len = n;
      while (n++ < 5) word = word * 85 + 84;
      for (let i = 0; i < len-1; i++) out.push(word >>> (24-8*i) & 255);
      word = n = 0;
    }
    for (const c of s.replace(/^<~/,'').split('~')[0].replace(/\s/g,'')) {
      if (c === 'z' && !n) { out.push(0,0,0,0); continue; }
      if (c < '!' || c > 'u') throw Error('ASCII85');
      word = word * 85 + c.charCodeAt(0)-33;
      if (++n === 5) flush();
    }
    if (n) flush();
    return Uint8Array.from(out);
  }
  const list = v => v == null ? [] : Array.isArray(v) ? v : [v];
  async function decode(dict) {
    if (!dict?.raw) throw Error('PDF stream');
    let data = dict.raw;
    const filters = list(dict.Filter);
    for (const [i, filter] of filters.entries()) {
      if (filter === '/FlateDecode' || filter === '/Fl') {
        const inflate = async fmt => new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream(fmt))).arrayBuffer());
        try { data = await inflate('deflate'); } catch { data = await inflate('deflate-raw'); }
        data = predictor(data, list(dict.DecodeParms)[i]);
      } else if (filter === '/ASCIIHexDecode' || filter === '/AHx') {
        const h = binary(data).split('>')[0].replace(/\s/g,'');
        data = bytesOf(hex(h.length % 2 ? h+'0' : h));
      } else if (filter === '/ASCII85Decode' || filter === '/A85') data = ascii85(binary(data));
      else throw Error('未対応のPDFフィルター ' + filter);
    }
    return binary(data);
  }

  async function parse(bytes) {
    const s = binary(bytes), entries = new Map(), cache = new Map(), seen = new Set();
    const start = Number(/startxref\s+(\d+)/.exec(s.slice(s.lastIndexOf('startxref')))?.[1]);
    if (!s.slice(0,1024).includes('%PDF-') || !Number.isInteger(start)) throw Error('PDF startxref');
    function indirect(pos) {
      const r = new Reader(s,pos);
      r.token(); r.token();
      if (r.token() !== 'obj') throw Error('PDF object at ' + pos);
      const obj = r.value();
      if (obj && typeof obj === 'object' && r.token() === 'stream') {
        const from = r.pos + (/^[ \t]*(?:\r\n?|\n)/.exec(s.slice(r.pos,r.pos+32))?.[0].length || 0);
        const end = Number.isInteger(obj.Length) ? from + obj.Length : s.indexOf('endstream',from);
        Object.defineProperty(obj,'raw',{value:bytes.subarray(from,end)});
      }
      return obj;
    }
    async function section(pos, local) {
      if (!Number.isInteger(pos) || pos < 0 || pos >= s.length || seen.has(pos)) throw Error('PDF xref cycle');
      seen.add(pos);
      const r = new Reader(s,pos);
      if (r.token() === 'xref') {
        for (;;) {
          const first = r.token();
          if (first === 'trailer') break;
          const count = r.token();
          if (!Number.isInteger(first) || !Number.isInteger(count) || count > s.length) throw Error('PDF xref');
          for (let i = 0; i < count; i++) {
            const offset = r.token(), gen = r.token();
            local.set(first+i,{type:r.token() === 'n' ? 1 : 0,offset,gen});
          }
        }
        const trailer = r.value();
        if (trailer.XRefStm != null) await section(trailer.XRefStm,local);
        return trailer;
      }
      const dict = indirect(pos), data = await decode(dict);
      let at = 0;
      function field(width) {
        let v = 0;
        if (width < 0 || at + width > data.length) throw Error('PDF xref width');
        for (let i=0;i<width;i++) v = v*256 + data.charCodeAt(at++);
        return v;
      }
      const index = dict.Index || [0,dict.Size], [a,b,c] = dict.W;
      if (!(a+b+c > 0)) throw Error('PDF W');
      for (let j=0;j<index.length;j+=2) for (let i=0;i<index[j+1];i++)
        local.set(index[j]+i,{type:a ? field(a) : 1,offset:field(b),gen:field(c)});
      return dict;
    }
    const trailer = Object.create(null);
    for (let pos=start;pos != null;) {
      const local = new Map(), t = await section(pos,local);
      for (const [id,e] of local) if (!entries.has(id)) entries.set(id,e);
      for (const k of Object.keys(t)) if (!(k in trailer)) trailer[k] = t[k];
      pos = t.Prev;
    }
    const encrypted = !!trailer.Encrypt;
    const streams = new Map();
    async function get(ref) {
      if (!(ref instanceof Ref)) return ref;
      const e = entries.get(ref.id);
      if (!e?.type) return null;
      if (cache.has(ref.id)) return cache.get(ref.id);
      if (e.type === 1) cache.set(ref.id,indirect(e.offset));
      else if (e.type === 2) {
        if (entries.get(e.offset)?.type !== 1) throw Error('PDF ObjStm');
        if (!streams.has(e.offset)) streams.set(e.offset,(async () => {
          const dict = await get(new Ref(e.offset)), data = await decode(dict), r = new Reader(data);
          const offsets = [];
          if (dict.N > data.length) throw Error('PDF ObjStm count');
          for (let i=0;i<dict.N;i++) { r.token(); offsets.push(dict.First+r.token()); }
          return {data,offsets};
        })());
        const {data,offsets} = await streams.get(e.offset);
        cache.set(ref.id,new Reader(data,offsets[e.gen]).value());
      }
      return cache.get(ref.id);
    }
    const pages = [], visited = new Set();
    async function walk(ref, inherited = {}) {
      const node = await get(ref);
      if (!node || visited.has(node)) return;
      visited.add(node);
      const props = {...inherited};
      for (const key of ['MediaBox','CropBox','Rotate','Resources']) if (node[key] != null) props[key] = await get(node[key]);
      if (node.Type === '/Pages') {
        for (const child of await get(node.Kids) || []) await walk(child,props);
      } else if (node.Type === '/Page') {
        const media = props.MediaBox || [0,0,612,792], crop = props.CropBox || media;
        const box = crop.map((v,i)=>(i<2 ? Math.max : Math.min)(v,media[i]));
        const view = box[2]>box[0] && box[3]>box[1] ? box : crop;
        pages.push({ref,node,view,rotate:((props.Rotate || 0)%360+360)%360,resources:props.Resources});
      }
    }
    let root;
    try { root = await get(trailer.Root); await walk(root.Pages); } catch (error) { if (!encrypted) throw error; }
    if (!pages.length && encrypted) {
      const count = (await get(root?.Pages).catch(()=>null))?.Count || 1;
      for (let i=0;i<Math.min(count,100000);i++) pages.push({view:[0,0,612,792],rotate:0});
    }
    if (!pages.length) throw Error('PDF pages');
    return {get,pages,encrypted,start,trailer,streamXref:!s.startsWith('xref',start),fonts:new Map()};
  }

  function cmap(text) {
    const codes = new Map(), ranges = [];
    const int = s => { let n=0; for (const c of s) n = n*256+c.charCodeAt(0); return n; };
    for (const [,kind,body] of text.matchAll(/begin(codespacerange|bfchar|bfrange)\b([\s\S]*?)end\1/g)) {
      const r = new Reader(body);
      for (;;) {
        const a = r.value(false);
        if (a === undefined) break;
        const b = r.value(false), start = int(a.value);
        if (kind === 'codespacerange') ranges.push([a.value.length,start,int(b.value)]);
        else if (kind === 'bfchar') codes.set(a.value,utf16(b.value));
        else {
          const dest = r.value(false), end = int(b.value);
          if (end-start > 65535) throw Error('PDF CMap range');
          for (let i=0;i<=end-start;i++) {
            const key = hex((start+i).toString(16).padStart(a.value.length*2,'0'));
            if (Array.isArray(dest)) codes.set(key,utf16(dest[i].value));
            else {
              const bytes = bytesOf(dest.value);
              let carry = i;
              for (let j=bytes.length-1;j>=0 && carry;j--) {
                carry += bytes[j]; bytes[j] = carry & 255; carry >>= 8;
              }
              codes.set(key,utf16(binary(bytes)));
            }
          }
        }
      }
    }
    return {codes,ranges,int};
  }
  // PDF simple encodings, indexed from byte 32. NUL marks an unassigned slot.
  // Values follow the PDF encoding vectors and Adobe glyph names.
  const simpleEncodings = new Map([
    ['/StandardEncoding',
      " !\"#$%&’()*+,-./0123456789:;<=>?" +
      "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_" +
      "‘abcdefghijklmnopqrstuvwxyz{|}~\0" +
      "\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0" +
      "\0¡¢£⁄¥ƒ§¤'“«‹›ﬁﬂ\0–†‡·\0¶•‚„”»…‰\0¿" +
      "\0`´ˆ˜¯˘˙¨\0˚¸\0˝˛ˇ—\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0" +
      "\0Æ\0ª\0\0\0\0ŁØŒº\0\0\0\0\0æ\0\0\0ı\0\0łøœß\0\0\0\0"],
    ['/WinAnsiEncoding',
      " !\"#$%&'()*+,-./0123456789:;<=>?" +
      "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_" +
      "`abcdefghijklmnopqrstuvwxyz{|}~•" +
      "€•‚ƒ„…†‡ˆ‰Š‹Œ•Ž••‘’“”•–—˜™š›œ•žŸ" +
      " ¡¢£¤¥¦§¨©ª«¬-®¯°±²³´µ¶·¸¹º»¼½¾¿" +
      "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞß" +
      "àáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ"],
    ['/MacRomanEncoding',
      " !\"#$%&'()*+,-./0123456789:;<=>?" +
      "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_" +
      "`abcdefghijklmnopqrstuvwxyz{|}~\0" +
      "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü" +
      "†°¢£§•¶ß®©™´¨\0ÆØ\0±\0\0¥µ\0\0\0\0\0ªº\0æø" +
      "¿¡¬\0ƒ\0\0«»… ÀÃÕŒœ–—“”‘’÷\0ÿŸ⁄¤‹›ﬁﬂ" +
      "‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\0ÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ"],
    ['/MacExpertEncoding',
      " ⁽⁾‥․,-.⁄:;\0\0" +
      "\0\0\0\0\0\0¼½¾⅛⅜⅝⅞⅓⅔\0\0\0\0\0\0ﬀﬁﬂﬃﬄ₍\0₎" +
      "₡\0" +
      "\0\0\0\0\0" +
      "\0⁸₄₃₆₈₇\0₂\0\0₅\0\0\0\0\0₉₀" +
      "₁\0\0\0\0\0\0\0\0\0\0\0‒\0\0\0\0\0\0¹²³⁴⁵⁶" +
      "⁷⁹⁰\0\0\0\0\0\0\0\0ⁿ\0\0\0\0"],
  ]);
  const standardLatin = /^\/(?:Helvetica(?:-Bold|-Oblique|-BoldOblique)?|Courier(?:-Bold|-Oblique|-BoldOblique)?|Times-(?:Roman|Bold|Italic|BoldItalic))$/;
  // AGL for new fonts plus names used by the four PDF encodings.
  const glyphs = Object.create(null);
  function group(names,chars) { names.split(' ').forEach((n,i)=>glyphs[n]=chars[i]); }
  group('space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash'," !\"#$%&'()*+,-./");
  group('zero one two three four five six seven eight nine colon semicolon less equal greater question',"0123456789:;<=>?");
  group('at A B C D E F G H I J K L M N O',"@ABCDEFGHIJKLMNO");
  group('P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore',"PQRSTUVWXYZ[\\]^_");
  group('grave a b c d e f g h i j k l m n o',"`abcdefghijklmno");
  group('p q r s t u v w x y z braceleft bar braceright asciitilde exclamdown',"pqrstuvwxyz{|}~¡");
  group('cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot registered macron degree plusminus twosuperior',"¢£¤¥¦§¨©ª«¬®¯°±²");
  group('threesuperior acute mu paragraph periodcentered cedilla onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown Agrave Aacute Acircumflex',"³´µ¶·¸¹º»¼½¾¿ÀÁÂ");
  group('Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis Eth Ntilde Ograve',"ÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒ");
  group('Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls agrave aacute acircumflex',"ÓÔÕÖ×ØÙÚÛÜÝÞßàáâ");
  group('atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave iacute icircumflex idieresis eth ntilde ograve',"ãäåæçèéêëìíîïðñò");
  group('oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis Amacron amacron Abreve',"óôõö÷øùúûüýþÿĀāĂ");
  group('abreve Aogonek aogonek Cacute cacute Ccircumflex ccircumflex Cdotaccent cdotaccent Ccaron ccaron Dcaron dcaron Dcroat dcroat Emacron',"ăĄąĆćĈĉĊċČčĎďĐđĒ");
  group('emacron Ebreve ebreve Edotaccent edotaccent Eogonek eogonek Ecaron ecaron Gcircumflex gcircumflex Gbreve gbreve Gdotaccent gdotaccent Hcircumflex',"ēĔĕĖėĘęĚěĜĝĞğĠġĤ");
  group('hcircumflex Hbar hbar Itilde itilde Imacron imacron Ibreve ibreve Iogonek iogonek Idotaccent dotlessi IJ ij Jcircumflex',"ĥĦħĨĩĪīĬĭĮįİıĲĳĴ");
  group('jcircumflex kgreenlandic Lacute lacute Lcaron lcaron Ldot ldot Lslash lslash Nacute nacute Ncaron ncaron napostrophe Eng',"ĵĸĹĺĽľĿŀŁłŃńŇňŉŊ");
  group('eng Omacron omacron Obreve obreve Ohungarumlaut ohungarumlaut OE oe Racute racute Rcaron rcaron Sacute sacute Scircumflex',"ŋŌōŎŏŐőŒœŔŕŘřŚśŜ");
  group('scircumflex Scedilla scedilla Scaron scaron Tcaron tcaron Tbar tbar Utilde utilde Umacron umacron Ubreve ubreve Uring',"ŝŞşŠšŤťŦŧŨũŪūŬŭŮ");
  group('uring Uhungarumlaut uhungarumlaut Uogonek uogonek Wcircumflex wcircumflex Ycircumflex ycircumflex Ydieresis Zacute zacute Zdotaccent zdotaccent Zcaron zcaron',"ůŰűŲųŴŵŶŷŸŹźŻżŽž");
  group('longs florin Ohorn ohorn Uhorn uhorn Gcaron gcaron Aringacute aringacute AEacute aeacute Oslashacute oslashacute circumflex caron',"ſƒƠơƯưǦǧǺǻǼǽǾǿˆˇ");
  group('breve dotaccent ring ogonek tilde hungarumlaut gravecomb acutecomb tildecomb hookabovecomb dotbelowcomb tonos dieresistonos Alphatonos anoteleia Epsilontonos',"˘˙˚˛˜˝̣̀́̃̉΄΅Ά·Έ");
  group('Etatonos Iotatonos Omicrontonos Upsilontonos Omegatonos iotadieresistonos Alpha Beta Gamma Epsilon Zeta Eta Theta Iota Kappa Lambda',"ΉΊΌΎΏΐΑΒΓΕΖΗΘΙΚΛ");
  group('Mu Nu Xi Omicron Pi Rho Sigma Tau Upsilon Phi Chi Psi Iotadieresis Upsilondieresis alphatonos epsilontonos',"ΜΝΞΟΠΡΣΤΥΦΧΨΪΫάέ");
  group('etatonos iotatonos upsilondieresistonos alpha beta gamma delta epsilon zeta eta theta iota kappa lambda nu xi',"ήίΰαβγδεζηθικλνξ");
  group('omicron pi rho sigma1 sigma tau upsilon phi chi psi omega iotadieresis upsilondieresis omicrontonos upsilontonos omegatonos',"οπρςστυφχψωϊϋόύώ");
  group('theta1 Upsilon1 phi1 omega1 Wgrave wgrave Wacute wacute Wdieresis wdieresis Ygrave ygrave figuredash endash emdash underscoredbl',"ϑϒϕϖẀẁẂẃẄẅỲỳ‒–—‗");
  group('quoteleft quoteright quotesinglbase quotereversed quotedblleft quotedblright quotedblbase dagger daggerdbl bullet onedotenleader twodotenleader ellipsis perthousand minute second',"‘’‚‛“”„†‡•․‥…‰′″");
  group('guilsinglleft guilsinglright exclamdbl fraction zerosuperior foursuperior fivesuperior sixsuperior sevensuperior eightsuperior ninesuperior parenleftsuperior parenrightsuperior nsuperior zeroinferior oneinferior',"‹›‼⁄⁰⁴⁵⁶⁷⁸⁹⁽⁾ⁿ₀₁");
  group('twoinferior threeinferior fourinferior fiveinferior sixinferior seveninferior eightinferior nineinferior parenleftinferior parenrightinferior colonmonetary franc lira peseta dong Euro',"₂₃₄₅₆₇₈₉₍₎₡₣₤₧₫€");
  group('Ifraktur weierstrass Rfraktur prescription trademark Omega estimated aleph onethird twothirds oneeighth threeeighths fiveeighths seveneighths arrowleft arrowup',"ℑ℘ℜ℞™Ω℮ℵ⅓⅔⅛⅜⅝⅞←↑");
  group('arrowright arrowdown arrowboth arrowupdn arrowupdnbse carriagereturn arrowdblleft arrowdblup arrowdblright arrowdbldown arrowdblboth universal partialdiff existential emptyset Delta',"→↓↔↕↨↵⇐⇑⇒⇓⇔∀∂∃∅∆");
  group('gradient element notelement suchthat product summation minus asteriskmath radical proportional infinity orthogonal angle logicaland logicalor intersection',"∇∈∉∋∏∑−∗√∝∞∟∠∧∨∩");
  group('union integral therefore similar congruent approxequal notequal equivalence lessequal greaterequal propersubset propersuperset notsubset reflexsubset reflexsuperset circleplus',"∪∫∴∼≅≈≠≡≤≥⊂⊃⊄⊆⊇⊕");
  group('circlemultiply perpendicular dotmath house revlogicalnot integraltp integralbt angleleft angleright SF100000 SF110000 SF010000 SF030000 SF020000 SF040000 SF080000',"⊗⊥⋅⌂⌐⌠⌡〈〉─│┌┐└┘├");
  group('SF090000 SF060000 SF070000 SF050000 SF430000 SF240000 SF510000 SF520000 SF390000 SF220000 SF210000 SF250000 SF500000 SF490000 SF380000 SF280000',"┤┬┴┼═║╒╓╔╕╖╗╘╙╚╛");
  group('SF270000 SF260000 SF360000 SF370000 SF420000 SF190000 SF200000 SF230000 SF470000 SF480000 SF410000 SF450000 SF460000 SF400000 SF540000 SF530000',"╜╝╞╟╠╡╢╣╤╥╦╧╨╩╪╫");
  group('SF440000 upblock dnblock block lfblock rtblock ltshade shade dkshade filledbox H22073 H18543 H18551 filledrect triagup triagrt',"╬▀▄█▌▐░▒▓■□▪▫▬▲►");
  group('triagdn triaglf lozenge circle H18533 invbullet invcircle openbullet smileface invsmileface sun female male spade club heart',"▼◄◊○●◘◙◦☺☻☼♀♂♠♣♥");
  group('diamond musicalnote musicalnotedbl onefitted rupiah threequartersemdash centinferior centsuperior commainferior commasuperior dollarinferior dollarsuperior hypheninferior hyphensuperior periodinferior periodsuperior',"♦♪♫");
  group('asuperior bsuperior dsuperior esuperior isuperior lsuperior msuperior osuperior rsuperior ssuperior tsuperior Brevesmall Caronsmall Circumflexsmall Dotaccentsmall Hungarumlautsmall',"");
  group('Lslashsmall OEsmall Ogoneksmall Ringsmall Scaronsmall Tildesmall Zcaronsmall exclamsmall dollaroldstyle ampersandsmall zerooldstyle oneoldstyle twooldstyle threeoldstyle fouroldstyle fiveoldstyle',"");
  group('sixoldstyle sevenoldstyle eightoldstyle nineoldstyle questionsmall Gravesmall Asmall Bsmall Csmall Dsmall Esmall Fsmall Gsmall Hsmall Ismall Jsmall',"");
  group('Ksmall Lsmall Msmall Nsmall Osmall Psmall Qsmall Rsmall Ssmall Tsmall Usmall Vsmall Wsmall Xsmall Ysmall Zsmall',"");
  group('exclamdownsmall centoldstyle Dieresissmall Macronsmall Acutesmall Cedillasmall questiondownsmall Agravesmall Aacutesmall Acircumflexsmall Atildesmall Adieresissmall Aringsmall AEsmall Ccedillasmall Egravesmall',"");
  group('Eacutesmall Ecircumflexsmall Edieresissmall Igravesmall Iacutesmall Icircumflexsmall Idieresissmall Ethsmall Ntildesmall Ogravesmall Oacutesmall Ocircumflexsmall Otildesmall Odieresissmall Oslashsmall Ugravesmall',"");
  group('Uacutesmall Ucircumflexsmall Udieresissmall Yacutesmall Thornsmall Ydieresissmall ff fi fl ffi ffl',"ﬀﬁﬂﬃﬄ");
  function glyph(name) {
    const n = name.slice(1).split('.')[0];
    if (glyphs[n]) return glyphs[n];
    if (/^uni(?:[\da-fA-F]{4})+$/.test(n)) {
      const units = n.slice(3).match(/..../g).map(h=>parseInt(h,16));
      if (units.every(validScalar)) return units.map(v=>String.fromCodePoint(v)).join('');
    } else if (/^u[\da-fA-F]{4,6}$/.test(n)) {
      const v = parseInt(n.slice(1),16);
      if (validScalar(v)) return String.fromCodePoint(v);
    }
  }
  function validScalar(v) {
    return v > 0 && v <= 0x10ffff && !(v >= 0xd800 && v <= 0xdfff);
  }
  const helvetica = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
    ...Array(10).fill(556),278,278,584,584,584,556,1015,
    667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,
    278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
  async function readFont(pdf, f, name) {
    const {get} = pdf;
    if (!f) throw Error('PDF font missing');
    const cid = f.Subtype === '/Type0', enc = await get(f.Encoding);
    const descriptor = await get(f.FontDescriptor);
    const implicitLatin = f.Encoding == null && (f.Subtype === '/Type1' || f.Subtype === '/TrueType') &&
      standardLatin.test(f.BaseFont) && !((await get(descriptor?.Flags)) & 4);
    const base = implicitLatin ? '/StandardEncoding' : typeof enc === 'string' ? enc : await get(enc?.BaseEncoding);
    const encoding = simpleEncodings.get(base);
    const vertical = cid && /-V$/.test(base);
    const multi = cid && /^\/Uni(?:JIS|GB|CNS|KS)-(?:UTF16|UCS2)-[HV]$/.test(base);
    const sjis = cid && /^\/(?:90ms|90msp|83pv|Add|Ext)-RKSJ-[HV]$/.test(base);
    const decoder = sjis && new TextDecoder('shift-jis');
    const toUnicode = await get(f.ToUnicode);
    const {codes,ranges,int} = cmap(toUnicode?.raw ? await decode(toUnicode) : '');
    const differences = new Map();
    let idx = 0;
    for (const d of await get(enc?.Differences) || []) {
      if (typeof d === 'number') idx = d;
      else differences.set(idx++,glyph(d));
    }
    const desc = cid ? await get((await get(f.DescendantFonts))?.[0]) : f;
    const widths = await get(desc?.Widths), w = await get(desc?.W) || [], byCid = new Map();
    for (let i=0;i<w.length;) {
      const first = w[i++], next = await get(w[i++]);
      if (Array.isArray(next)) next.forEach((v,k)=>byCid.set(first+k,v));
      else {
        const width = w[i++];
        for (let k=first;k<=next && k<=65535;k++) byCid.set(k,width);
      }
    }
    const matrix = await get(f.FontMatrix);
    const missing = (cid ? await get(desc?.FontDescriptor) : descriptor)?.MissingWidth;
    function read(s,i) {
      const first = s.charCodeAt(i);
      let len = cid ? 2 : 1;
      if (sjis) len = (first>=129 && first<=159 || first>=224 && first<=252) ? 2 : 1;
      else if (multi && first>=216 && first<=219) len = 4;
      else if (cid) for (const [size,min,max] of ranges) {
        const code = int(s.slice(i,i+size));
        if (code >= min && code <= max) { len = size; break; }
      }
      const raw = s.slice(i,i+len), id = int(raw);
      let str = codes.get(raw);
      if (str == null) {
        if (multi) str = utf16(raw);
        else if (sjis) str = decoder.decode(bytesOf(raw));
        // An explicit Differences entry masks the base even when its name is unknown.
        else if (!cid) str = differences.has(id) ? differences.get(id) : encoding?.[id-32];
      }
      if (!str || str === '\0') throw Error('ToUnicodeやフォントの符号化情報から文字を特定できないため、このページは未検査です。');
      const width = cid ? byCid.get(id) ?? desc?.DW ?? 1000 :
        widths?.[id-(f.FirstChar || 0)] ?? missing ?? (/Courier/.test(f.BaseFont) ? 600 : helvetica[id-32] ?? 500);
      return {len,str,width:width*(matrix?.[0] ?? .001)};
    }
    return {name,vertical,read};
  }

  const identity = [1,0,0,1,0,0];
  function mul([a,b,c,d,e,f],[g,h,i,j,k,l]) {
    return [a*g+c*h,b*g+d*h,a*i+c*j,b*i+d*j,a*k+c*l+e,b*k+d*l+f];
  }
  const move = (m,x,y) => mul(m,[1,0,0,1,x,y]);
  async function extract(pdf,page,proxy) {
    const {get,fonts} = pdf, items = [], styles = Object.create(null);
    let last, active;
    function emit(str,transform,font,advance) {
      const [a,b,c,d,x,y] = transform, size = Math.hypot(c,d), across = Math.hypot(a,b) || 1;
      const vertical = font.vertical;
      const gap = last ? ((x-last.x)*a+(y-last.y)*b)/across : 0;
      const dy = last ? Math.abs((y-last.y)*a-(x-last.x)*b)/across : 0;
      const item = (text,width,height) => ({str:text,dir:vertical?'ttb':'ltr',width,height,transform,fontName:font.name,hasEOL:false});
      if (last && !vertical) {
        if (dy > size*.5) {
          if (active) active.hasEOL = true;
          else items.push({...item('',0,0),hasEOL:true});
          active = null;
        } else {
          if (gap < -size*.2 || dy > size*.25) active = null;
          if (gap > size*.6 || (!active && gap > size*.1)) {
            items.push({...item(' ',gap,0),transform:last.end});
            active = null;
          } else if (active && gap > size*.1) active.str += ' ';
        }
      }
      if (!active) {
        active = item('',vertical ? across : 0,vertical ? 0 : size);
        items.push(active);
      }
      active.str += str.replace(/[ﬀ-ﬆ]/g,c=>c.normalize('NFKC'));
      if (vertical) active.height += advance;
      else active.width = ((x-active.transform[4])*a+(y-active.transform[5])*b)/across + advance;
      const end = move(transform,vertical ? 0 : advance/across,vertical ? -advance/size : 0);
      last = {x:end[4],y:end[5],end};
    }
    async function run(text,resources,state,depth) {
      if (depth > 16) throw Error('PDF Form nesting');
      const r = new Reader(text), stack = [], args = [];
      let tm = identity, line = identity;
      function translate(x,y) { tm = line = move(line,x,y); }
      function show(values) {
        const {font,size,scale,rise,ctm,tc,tw} = state;
        if (!font) throw Error('PDF font');
        for (const part of values) {
          if (typeof part === 'number') {
            const dx = -part*size/1000;
            tm = font.vertical ? move(tm,0,dx) : move(tm,dx*scale,0);
            continue;
          }
          const raw = part.value;
          for (let i=0;i<raw.length;) {
            const {len,str,width} = font.read(raw,i);
            const spacing = tc + (len === 1 && raw.charCodeAt(i) === 32 ? tw : 0);
            i += len;
            if (str.trim() && size) {
              const m = mul(mul(ctm,tm),[size*scale,0,0,size,0,rise]);
              emit(str,m,font,font.vertical ? Math.hypot(m[2],m[3]) : width*Math.hypot(m[0],m[1]));
            }
            tm = font.vertical ? move(tm,0,-size+spacing) : move(tm,(width*size+spacing)*scale,0);
          }
        }
      }
      for (;;) {
        const t = r.value(false);
        if (t === undefined) break;
        if (typeof t !== 'string' || t.startsWith('/')) { args.push(t); continue; }
        const [x,y,z] = args;
        switch(t) {
          case 'q': stack.push({...state}); break;
          case 'Q': state = stack.pop() || state; active = null; break;
          case 'cm': state.ctm = mul(state.ctm,args); break;
          case 'BT': tm = line = identity; break;
          case 'ET': active = null; break;
          case 'Tf': {
            const dict = await get((await get(resources?.Font))?.[x.slice(1)]);
            if (!fonts.has(dict)) fonts.set(dict,readFont(pdf,dict,'f'+fonts.size));
            const f = await fonts.get(dict);
            if (f !== state.font || y !== state.size) active = null;
            state.font = f; state.size = y;
            styles[f.name] = {vertical:f.vertical,fontFamily:dict.BaseFont || 'sans-serif'};
            break;
          }
          case 'Tc': state.tc = x; break;
          case 'Tw': state.tw = x; break;
          case 'Tz': state.scale = x/100; break;
          case 'TL': state.leading = x; break;
          case 'Ts': state.rise = x; break;
          case 'Tm': tm = line = args.slice(); break;
          case 'TD': state.leading = -y; translate(x,y); break;
          case 'Td': translate(x,y); break;
          case 'T*': translate(0,-state.leading); break;
          case 'Tj': show([x]); break;
          case 'TJ': show(x); break;
          case "'": translate(0,-state.leading); show([x]); break;
          case '"': state.tw=x; state.tc=y; translate(0,-state.leading); show([z]); break;
          case 'Do': {
            const o = await get((await get(resources?.XObject))?.[x.slice(1)]);
            if (o?.Subtype === '/Image') proxy.hasImages = true;
            if (o?.Subtype === '/Form') {
              active = null;
              await run(await decode(o),await get(o.Resources) || resources,{...state,ctm:mul(state.ctm,await get(o.Matrix) || identity)},depth+1);
              active = null;
            }
            break;
          }
          case 'BI': {
            proxy.hasImages = true;
            const end = /\sEI(?=\s|$)/g;
            end.lastIndex = r.pos;
            if (!end.exec(text)) throw Error('PDF inline image');
            r.pos = end.lastIndex;
            break;
          }
        }
        args.length = 0;
      }
    }
    const parts = [];
    for (const ref of list(await get(page.node.Contents))) parts.push(await decode(await get(ref)));
    await run(parts.join('\n'),page.resources,{ctm:identity,tc:0,tw:0,scale:1,rise:0,leading:0},0);
    return {items,styles};
  }

  function viewport([left,bottom,right,top],scale,angle) {
    const rotation = (angle%360+360)%360;
    const m = ({0:[1,0,0,-1,-left,top],90:[0,1,1,0,-bottom,-left],
      180:[-1,0,0,1,right,-bottom],270:[0,-1,-1,0,top,right]})[rotation].map(n=>n*scale);
    const width = (rotation%180 ? top-bottom : right-left)*scale, height = (rotation%180 ? right-left : top-bottom)*scale;
    return {width,height,rotation,scale,transform:m,convertToViewportPoint:(x,y)=>move(m,x,y).slice(4)};
  }
  async function openPdfDocument(input,options={}) {
    const rawBytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const pdf = await parse(rawBytes);
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',rawBytes)),b=>b.toString(16).padStart(2,'0')).join('');
    const warning = pdf.encrypted ? '暗号化または権限保護されたPDFのため文字抽出に対応していません' : '';
    const destroy = async () => { pdf.fonts.clear(); };
    const doc = {numPages:pdf.pages.length,isEncrypted:pdf.encrypted,extractionWarning:warning,rawBytes,sha256,
      loadingTask:{destroy},destroy,cleanup:destroy,
      async getPage(pageNumber) {
        const p = pdf.pages[pageNumber-1];
        if (!p) throw Error('invalid_page');
        if (p.proxy) return p.proxy;
        let content;
        const proxy = p.proxy = {pageNumber,rotate:p.rotate,view:p.view,extractionWarning:warning,hasImages:false,
          getViewport({scale=1,rotation=p.rotate}={}) { return viewport(p.view,scale,rotation); },
          cleanup() { content = null; },
          async getTextContent() {
            if (proxy.extractionWarning) return {items:[],styles:{}};
            return content ||= extract(pdf,p,proxy).catch(e=>{
              doc.extractionWarning = proxy.extractionWarning = '文字抽出ができません。' + e.message;
              return {items:[],styles:{}};
            });
          },
          render({canvasContext,viewport,renderPageImage=options.renderPageImage,signal}={}) {
            const controller = new AbortController();
            const abort = () => controller.abort();
            signal?.addEventListener('abort',abort,{once:true});
            const promise = (async()=>{
              signal?.throwIfAborted();
              const image = await renderPageImage({sha256,rawBytes,pageNumber,destinationWidth:Math.ceil(viewport.width),viewport,signal:controller.signal});
              const bitmap = image instanceof Blob ? await createImageBitmap(image) : image;
              try {
                controller.signal.throwIfAborted();
                canvasContext.drawImage(bitmap,0,0,viewport.width,viewport.height);
              } finally { if (bitmap !== image) bitmap.close(); }
            })().finally(()=>signal?.removeEventListener('abort',abort));
            return {promise,cancel:abort};
          }};
        return proxy;
      }};
    return doc;
  }
  function serialize(v) {
    if (v == null) return 'null';
    if (v instanceof Ref) return v.id+' '+v.gen+' R';
    if (v instanceof Literal) return '<'+Array.from(bytesOf(v.value),b=>b.toString(16).padStart(2,'0')).join('')+'>';
    if (Array.isArray(v)) return '['+v.map(serialize).join(' ')+']';
    if (typeof v === 'object') return '<< '+Object.entries(v).map(([k,val])=>'/'+k+' '+serialize(val)).join(' ')+' >>';
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw Error('PDF number');
      return String(+v.toFixed(6));
    }
    return String(v);
  }
  function unicode(s='') {
    let raw = '\xfe\xff';
    for (let i=0;i<s.length;i++) raw += String.fromCharCode(s.charCodeAt(i)>>8,s.charCodeAt(i)&255);
    return new Literal(raw);
  }
  async function buildAnnotatedPdf(input,{items,modifiedAt=new Date()}) {
    const raw = input instanceof Uint8Array ? input : new Uint8Array(input);
    const pdf = await parse(raw);
    if (pdf.encrypted) throw Error('暗号化PDFには注釈を書き込めません。');
    let next = pdf.trailer.Size, located = 0, notes = 0, digits;
    const objects = new Map(), taken = new Map();
    const add = (dict,stream) => {
      const ref = new Ref(next++);
      objects.set(ref,{dict,stream});
      return ref;
    };
    const form = (dict,stream) => add({Type:'/XObject',Subtype:'/Form',...dict},stream);
    const date = new Literal('D:'+new Date(modifiedAt).toISOString().slice(0,19).replace(/\D/g,'')+'Z');
    function tag(page,pageNo,no,color,box) {
      const [x,y,right,upper] = page.view, crop = {x,y}, turn = page.rotate, W = right-x, H = upper-y;
      const heightOf = (x, y) => (turn === 90 ? W - (x - crop.x) : turn === 180 ? H - (y - crop.y) : turn === 270 ? x - crop.x : y - crop.y);
      const toPage = (u, v) => (turn === 90 ? [crop.x + W - v, crop.y + u] : turn === 180 ? [crop.x + W - u, crop.y + H - v] : turn === 270 ? [crop.x + v, crop.y + H - u] : [crop.x + u, crop.y + v]);
      const seenWidth = turn % 180 ? H : W, seenHeight = turn % 180 ? W : H, text = String(no), w = 7 + text.length * 5.6, tall = 13, gap = 1.5;
      const top = Math.min(seenHeight - tall - 3, box ? (heightOf(box[0], box[1]) + heightOf(box[2], box[3])) / 2 - tall / 2 : seenHeight - 28);
      const used = taken.get(pageNo) || [];
      taken.set(pageNo, used);
      let column = 0, v = Math.max(3, top);
      // 同じ高さに札が重なるときは下へ、下端まで埋まったら隣の列へずらす。
      while (used.some(t => t.column === column && t.right === !box && Math.abs(t.v - v) < tall + gap)) { v -= tall + gap; if (v < 3) { column++; v = Math.max(3, top); } }
      used.push({ column, v, right: !box });
      const u = box ? 3 + column * 26 : seenWidth - w - 6 - column * 26;
      const [x1, y1] = toPage(u, v), [x2, y2] = toPage(u + w, v + tall), a = turn * Math.PI / 180, cos = Math.round(Math.cos(a)), sin = Math.round(Math.sin(a));
      digits ||= add({Type:'/Font',Subtype:'/Type1',BaseFont:'/Helvetica-Bold',Encoding:'/WinAnsiEncoding'});
      const look = form({BBox:[0,0,w,tall],Matrix:[cos,sin,-sin,cos,0,0],Resources:{Font:{N:digits}}},
        color.join(' ')+' rg 0 0 '+w+' 13 re f BT /N 9.5 Tf 1 1 1 rg '+((w-text.length*5.28)/2)+' 3.2 Td ('+text+') Tj ET');
      return {Subtype:'/Text',Name:'/Comment',Rect:[Math.min(x1,x2),Math.min(y1,y2),Math.max(x1,x2),Math.max(y1,y2)],AP:{N:look}};
    }
    for (const {pageNumber,no,title,contents,rects,color} of items) {
      const page = pdf.pages[pageNumber-1];
      if (!page || !Number.isInteger(no)) throw Error('invalid_annotation');
      if (!objects.has(page.ref)) {
        const Annots = [...(await pdf.get(page.node.Annots) || [])];
        objects.set(page.ref,{dict:{...page.node,Annots}});
      }
      const target = objects.get(page.ref).dict.Annots;
      const ink = color.map(x=>Math.max(0,Math.min(1,+x)));
      const base = {Type:'/Annot',Contents:unicode(contents),T:unicode(title),C:ink,F:4,M:date,P:page.ref,NM:new Literal('kosei-'+no)};
      if (rects.length) {
        located++;
        const rect = [0,1,2,3].map(i=>(i<2?Math.min:Math.max)(...rects.map(b=>b[i])));
        const paint = '/G gs '+ink.join(' ')+' rg '+rects.map(([a,b,c,d])=>serialize([a,b,c-a,d-b]).slice(1,-1)+' re f').join(' ');
        const look = form({BBox:rect,Resources:{ExtGState:{G:{Type:'/ExtGState',BM:'/Multiply',ca:0.45}}},Group:{S:'/Transparency',CS:'/DeviceRGB'}},paint);
        const mark = add({...base,Subtype:'/Highlight',Rect:rect,QuadPoints:rects.flatMap(([a,b,c,d])=>[a,d,c,d,a,b,c,b]),AP:{N:look}});
        target.push(mark,add({...base,...tag(page,pageNumber,no,ink.map(x=>x*.63),rects[0]),NM:new Literal('kosei-'+no+'-no'),IRT:mark,RT:'/Group'}));
      } else {
        notes++;
        target.push(add({...base,...tag(page,pageNumber,no,ink.map(x=>x*.63),null)}));
      }
    }
    if (!objects.size) return {bytes:raw.slice(),located,notes,rasterized:false};
    let suffix = '\n';
    const offsets = new Map();
    function write(ref,dict,stream) {
      offsets.set(ref.id,[raw.length+suffix.length,ref.gen]);
      suffix += ref.id+' '+ref.gen+' obj\n';
      if (stream != null) suffix += serialize({...dict,Length:stream.length})+'\nstream\n'+stream+'\nendstream';
      else suffix += serialize(dict);
      suffix += '\nendobj\n';
    }
    for (const [ref,{dict,stream}] of objects) write(ref,dict,stream);
    const start = raw.length+suffix.length;
    const trailer = {Root:pdf.trailer.Root,Size:next,Prev:pdf.start};
    for (const k of ['ID','Info']) if (pdf.trailer[k]) trailer[k] = pdf.trailer[k];
    const ids = () => [...offsets.keys()].sort((a,b)=>a-b);
    if (pdf.streamXref) {
      const xref = new Ref(next);
      offsets.set(next,[start,0]);
      const index = [], data = [];
      for (const id of ids()) {
        index.push(id,1);
        const [pos,gen] = offsets.get(id);
        data.push(1,pos>>>24,pos>>>16,pos>>>8,pos,gen>>>8,gen);
      }
      write(xref,{...trailer,Size:next+1,Type:'/XRef',W:[1,4,2],Index:index},binary(Uint8Array.from(data)));
    } else {
      suffix += 'xref\n';
      for (const id of ids()) {
        const [pos,gen] = offsets.get(id);
        suffix += id+' 1\n'+String(pos).padStart(10,'0')+' '+String(gen).padStart(5,'0')+' n \n';
      }
      suffix += 'trailer\n'+serialize(trailer)+'\n';
    }
    suffix += 'startxref\n'+start+'\n%%EOF\n';
    const bytes = new Uint8Array(raw.length+suffix.length);
    bytes.set(raw); bytes.set(bytesOf(suffix),raw.length);
    return {bytes,located,notes,rasterized:false};
  }
  return {openPdfDocument,buildAnnotatedPdf};
}
const defaultEngine = createNativePdfEngine();
export async function openNativePdfDocument(bytes,options={}) { return defaultEngine.openPdfDocument(bytes,options); }
export async function buildNativeAnnotatedPdf(rawBytes,annotationPlan) { return defaultEngine.buildAnnotatedPdf(rawBytes,annotationPlan); }
