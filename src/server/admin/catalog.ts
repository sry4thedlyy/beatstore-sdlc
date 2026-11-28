import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { unzipSync } from 'fflate';
import type { ProductType, VariantKind } from '../../shared/catalog.js';
import { normalizeSearch } from '../catalog/model.js';
import { getProduct } from '../catalog/repository.js';

export class CatalogError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Slot = 'cover' | 'demo' | VariantKind;
const beatKinds: VariantKind[] = ['mp3', 'wav', 'trackout', 'exclusive'];
const kitKinds: VariantKind[] = ['drumkit'];
export const productKinds = (type: ProductType) => type === 'beat' ? beatKinds : kitKinds;

interface ProductDetails {
  title: string;
  description: string;
  genre: string | null;
  bpm: number | null;
  musicalKey: string | null;
}

function textField(value: unknown, limit: number, mandatory = false) {
  if (value == null || value === '') {
    if (mandatory) throw new CatalogError('Заполните обязательные поля.');
    return null;
  }
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw new CatalogError('Проверьте длину полей.');
  const text = value.trim();
  if (mandatory && !text) throw new CatalogError('Заполните обязательные поля.');
  return text || null;
}

export function productDetails(input: Record<string, unknown>, type: ProductType): ProductDetails {
  const beat = type === 'beat';
  const bpm = input.bpm === '' || input.bpm == null ? null : Number(input.bpm);
  if (beat && (bpm === null || !Number.isInteger(bpm) || bpm < 1 || bpm > 32767)) throw new CatalogError('Укажите целый BPM.');
  return {
    title: textField(input.title, 140, true)!,
    description: textField(input.description, 3000, true)!,
    genre: textField(input.genre, 80, beat),
    bpm: beat ? bpm : null,
    musicalKey: beat ? textField(input.musicalKey, 30, true) : null,
  };
}

function uploadFormat(file: Buffer, slot: Slot) {
  const wav = file.length >= 44 && file.toString('ascii', 0, 4) === 'RIFF' && file.toString('ascii', 8, 12) === 'WAVE';
  const png = file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = file.length >= 5 && file[0] === 255 && file[1] === 216 && file[2] === 255 &&
    file[file.length - 2] === 255 && file[file.length - 1] === 217;
  const mp3 = file.length >= 128 && (file.toString('ascii', 0, 3) === 'ID3' || (file[0] === 255 && (file[1]! & 224) === 224));
  if (slot === 'cover' && png) return { mime: 'image/png', extension: 'png' };
  if (slot === 'cover' && jpeg) return { mime: 'image/jpeg', extension: 'jpg' };
  if ((slot === 'demo' || slot === 'wav') && wav) return { mime: 'audio/wav', extension: 'wav' };
  if ((slot === 'demo' || slot === 'mp3') && mp3) return { mime: 'audio/mpeg', extension: 'mp3' };
  if (slot === 'trackout' || slot === 'exclusive' || slot === 'drumkit') {
    const items: string[] = [];
    try {
      unzipSync(file, {
        filter(entry) {
          const name = entry.name.replaceAll('\\', '/');
          if (name.startsWith('/') || name.includes(':') || name.split('/').includes('..')) throw new Error('Unsafe entry');
          if (!name.endsWith('/')) items.push(name.toLowerCase());
          return false; // Inspect the directory without unpacking untrusted archive contents.
        },
      });
    } catch { throw new CatalogError('Загрузите корректный ZIP без опасных имён файлов.'); }
    const project = /\.(json|flp|als|logicx|rpp|cpr|ptx|song)$/i;
    if (items.length === 0 || (slot === 'trackout' && !items.every(name => name.endsWith('.wav'))) ||
        (slot === 'exclusive' && !items.some(name => project.test(name)))) {
      throw new CatalogError(slot === 'trackout' ? 'Trackout должен содержать только WAV-дорожки.' : 'ZIP должен содержать комплект и, для Exclusive, файл проекта.');
    }
    return { mime: 'application/zip', extension: 'zip' };
  }
  throw new CatalogError('Формат файла не подходит для этого поля.');
}

export class AdminCatalog {
  constructor(private readonly pool: pg.Pool, private readonly storage: string) {}

  private async withProduct<T>(id: string, action: (client: pg.PoolClient, product: { type: ProductType; slug: string; sold: boolean }) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ type: ProductType; slug: string; sold: boolean }>(
        'SELECT type,slug,exclusive_sold_at IS NOT NULL AS sold FROM products WHERE id=$1 FOR UPDATE', [id],
      );
      const product = result.rows[0];
      if (!product) throw new CatalogError('Товар не найден.', 404);
      const value = await action(client, product);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async list() {
    const result = await this.pool.query(`
      SELECT p.id,p.slug,p.title,p.description,p.type,p.genre,p.bpm,p.musical_key AS "musicalKey",
        p.publication_status AS status,p.exclusive_sold_at IS NOT NULL AS sold,
        p.cover_file_id IS NOT NULL AS cover,p.demo_file_id IS NOT NULL AS demo,
        COALESCE((SELECT json_agg(json_build_object('kind',v.kind,'price',v.price::text,
          'file',EXISTS(SELECT 1 FROM variant_files f WHERE f.variant_id=v.id)))
          FROM purchase_variants v WHERE v.product_id=p.id),'[]'::json) AS variants
      FROM products p ORDER BY p.created_at DESC,p.slug`);
    return result.rows;
  }

  async create(type: ProductType, slug: string, input: Record<string, unknown>) {
    const data = productDetails(input, type);
    const result = await this.pool.query(
      `INSERT INTO products(id,slug,title,title_search,description,type,genre,bpm,musical_key)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (slug) DO NOTHING RETURNING id`,
      [randomUUID(),slug,data.title,normalizeSearch(data.title),data.description,type,data.genre,data.bpm,data.musicalKey],
    );
    if (!result.rows[0]) throw new CatalogError('Такой адрес карточки уже занят.', 409);
    return result.rows[0].id as string;
  }

  async edit(id: string, input: Record<string, unknown>) {
    await this.withProduct(id, async (client, product) => {
      const data = productDetails(input, product.type);
      await client.query(`UPDATE products SET title=$2,title_search=$3,description=$4,genre=$5,bpm=$6,musical_key=$7 WHERE id=$1`,
        [id,data.title,normalizeSearch(data.title),data.description,data.genre,data.bpm,data.musicalKey]);
    });
  }

  async price(id: string, kind: VariantKind, amount: string) {
    await this.withProduct(id, async (client, product) => {
      if (!productKinds(product.type).includes(kind)) throw new CatalogError('Вариант не подходит этому товару.');
      await client.query(`
        INSERT INTO purchase_variants(id,product_id,product_type,kind,price,terms,terms_version,template_version)
        SELECT $1,$2,$3,$4,$5,t.terms,t.terms_version,t.version FROM license_templates t
        WHERE t.kind=$4 AND t.version=$4 || '-edu-v1'
        ON CONFLICT(product_id,kind) DO UPDATE SET price=EXCLUDED.price`, [randomUUID(),id,product.type,kind,amount]);
    });
  }

  async upload(id: string, slot: Slot, bytes: Buffer) {
    const format = uploadFormat(bytes, slot);
    await this.withProduct(id, async (client, product) => {
      const variant = slot === 'cover' || slot === 'demo' ? undefined : (await client.query<{ id: string }>(
        'SELECT id FROM purchase_variants WHERE product_id=$1 AND kind=$2', [id,slot],
      )).rows[0];
      const publicAsset = slot === 'cover' || slot === 'demo';
      if (!publicAsset && !variant) throw new CatalogError('Сначала сохраните цену варианта.');
      const fileId = randomUUID();
      const visibility = publicAsset ? 'public' : 'private';
      const key = `${visibility}/uploads/${id}/${fileId}.${format.extension}`;
      const target = path.resolve(this.storage, key);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: 'wx' });
      const name = `${product.slug}-${slot}.${format.extension}`;
      await client.query(`INSERT INTO product_files (id,product_id,purpose,visibility,storage_key,original_name,media_type,byte_size,sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [fileId,id,publicAsset ? slot : 'primary',visibility,key,name,format.mime,bytes.length,createHash('sha256').update(bytes).digest('hex')]);
      if (publicAsset) {
        const column = slot === 'cover' ? 'cover_file_id' : 'demo_file_id';
        await client.query(`UPDATE products SET ${column}=$2 WHERE id=$1`, [id,fileId]);
      } else {
        await client.query('DELETE FROM variant_files WHERE variant_id=$1', [variant!.id]);
        await client.query('INSERT INTO variant_files (variant_id,file_id,product_id) VALUES ($1,$2,$3)', [variant!.id,fileId,id]);
      }
    });
  }

  async publish(id: string, publish: boolean) {
    await this.withProduct(id, async (client, product) => {
      if (!publish) {
        await client.query("UPDATE products SET publication_status='archived' WHERE id=$1", [id]);
        return;
      }
      if (product.sold) throw new CatalogError('Эксклюзив уже продан.', 409);
      const updated = await client.query(`UPDATE products SET publication_status='published'
        WHERE id=$1 AND cover_file_id IS NOT NULL AND demo_file_id IS NOT NULL`, [id]);
      if (!updated.rowCount || !await getProduct(client, product.slug)) {
        throw new CatalogError('Добавьте обложку, демо, цены и основные файлы всех вариантов.', 409);
      }
    });
  }

  async remove(id: string) {
    return this.withProduct(id, async client => {
      const orders = await client.query('SELECT 1 FROM orders WHERE product_id=$1 LIMIT 1', [id]);
      if (orders.rowCount) {
        await client.query("UPDATE products SET publication_status='archived' WHERE id=$1", [id]);
        return 'archived';
      }
      await client.query("UPDATE products SET publication_status='draft',cover_file_id=NULL,demo_file_id=NULL WHERE id=$1", [id]);
      await client.query('DELETE FROM variant_files WHERE product_id=$1', [id]);
      await client.query('DELETE FROM purchase_variants WHERE product_id=$1', [id]);
      await client.query('DELETE FROM product_files WHERE product_id=$1', [id]);
      await client.query('DELETE FROM products WHERE id=$1', [id]);
      return 'deleted';
    });
  }
}
