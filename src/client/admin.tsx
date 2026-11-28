import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { ProductType, VariantKind } from '../shared/catalog';

interface Draft {
  id: string;
  slug: string;
  type: ProductType;
  title: string;
  description: string;
  genre: string | null;
  bpm: number | null;
  musicalKey: string | null;
  status: 'draft' | 'published' | 'archived';
  sold: boolean;
  cover: boolean;
  demo: boolean;
  variants: { kind: VariantKind; price: string; file: boolean }[];
}
type CatalogState = { products: Draft[]; maxBytes: number };
const api = '/api/admin/products';
const kinds: Record<ProductType, VariantKind[]> = { beat: ['mp3', 'wav', 'trackout', 'exclusive'], drumkit: ['drumkit'] };
const labels: Record<VariantKind, string> = { mp3: 'MP3', wav: 'WAV', trackout: 'Trackout · ZIP дорожек', exclusive: 'Exclusive · ZIP проекта', drumkit: 'Драмкит · ZIP' };

async function request<T>(suffix = '', method = 'GET', body?: object) {
  const binary = body instanceof File;
  const response = await fetch(api + suffix, {
    method,
    headers: { 'X-Beatstore-Request': '1', 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
    body: binary ? body : body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 204) return undefined as T;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result as T;
}

function Action({ children, submit, label }: { children?: ReactNode; submit(values: FormData): Promise<void>; label: string }) {
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRunning(true);
    setMessage('');
    setFailed(false);
    try {
      await submit(new FormData(event.currentTarget));
      setMessage('Сохранено.');
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error && error.message || 'Действие не выполнено.');
    } finally { setRunning(false); }
  }
  return <form className="account-form" onSubmit={run}>
    {children}
    <button className="button" disabled={running}>{running ? 'Подождите…' : label}</button>
    {message && <p className={`account-feedback ${failed ? 'error' : ''}`} role={failed ? 'alert' : 'status'}>{message}</p>}
  </form>;
}

function Fields({ product, beat }: { product?: Draft; beat: boolean }) {
  return <>
    <label>Название <input name="title" defaultValue={product?.title} required maxLength={140} /></label>
    <label>Описание <textarea name="description" defaultValue={product?.description} required maxLength={3000} rows={3} /></label>
    <label>Жанр <input name="genre" defaultValue={product?.genre || ''} required={beat} maxLength={80} /></label>
    {beat && <div className="admin-fields">
      <label>BPM <input name="bpm" type="number" defaultValue={product?.bpm || ''} min={1} max={32767} required /></label>
      <label>Тональность <input name="musicalKey" defaultValue={product?.musicalKey || ''} maxLength={30} required /></label>
    </div>}
  </>;
}

function Upload({ title, url, accept, present, maxBytes, refresh }: { title: string; url: string; accept: string; present: boolean; maxBytes: number; refresh: () => Promise<void> }) {
  return <Action label={present ? 'Заменить файл' : 'Загрузить файл'} submit={async fields => {
    const file = fields.get('file');
    if (!(file instanceof File) || !file.size) throw new Error('Выберите файл.');
    if (file.size > maxBytes) throw new Error('Файл превышает допустимый размер.');
    await request(url, 'PUT', file);
    await refresh();
  }}>
    <label>{title} <input type="file" name="file" accept={accept} required /></label>
  </Action>;
}

function Editor({ product, maxBytes, refresh }: { product: Draft; maxBytes: number; refresh: () => Promise<void> }) {
  const [message, setMessage] = useState('');
  const url = '/' + product.id;
  return <article className="account-panel admin-editor">
    <p>{product.sold ? 'Эксклюзив продан' : { draft: 'Черновик', published: 'Опубликован', archived: 'Снят с публикации' }[product.status]}</p>
    <Action label="Сохранить описание" submit={async fields => { await request(url, 'PATCH', Object.fromEntries(fields)); await refresh(); }}>
      <Fields product={product} beat={product.type === 'beat'} />
    </Action>
    <div className="admin-fields">
      <Upload title="Обложка" url={url + '/files/cover'} accept=".png,.jpg,.jpeg" present={product.cover} maxBytes={maxBytes} refresh={refresh} />
      <Upload title="Демо" url={url + '/files/demo'} accept=".wav,.mp3" present={product.demo} maxBytes={maxBytes} refresh={refresh} />
    </div>
    <div className="admin-variants">
      {kinds[product.type].map(kind => {
        const variant = product.variants.find(item => item.kind === kind);
        return <fieldset key={kind}>
          <legend>{labels[kind]}</legend>
          <Action label="Сохранить цену" submit={async fields => {
            const raw = String(fields.get('price')).trim().replace(',', '.');
            if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(raw)) throw new Error('Введите сумму в рублях.');
            const [whole, fraction = ''] = raw.split('.');
            await request(url + '/prices/' + kind, 'POST', { price: whole + '.' + fraction.padEnd(2, '0') });
            await refresh();
          }}>
            <label>Цена, ₽ <input name="price" inputMode="decimal" defaultValue={variant?.price} required /></label>
          </Action>
          {variant && <Upload title="Основной файл" url={url + '/files/' + kind} accept={kind === 'wav' || kind === 'mp3' ? '.' + kind : '.zip'} present={variant.file} maxBytes={maxBytes} refresh={refresh} />}
        </fieldset>;
      })}
    </div>
    {!product.sold && <Action label={product.status === 'published' ? 'Снять с публикации' : 'Опубликовать'} submit={async () => {
      await request(url + '/publication', 'POST', { publish: product.status !== 'published' });
      await refresh();
    }} />}
    <button type="button" className="account-signout" onClick={async () => {
      if (!window.confirm('Убрать товар из каталога? Если у него есть заказы, товар будет снят с публикации.')) return;
      try { await request(url, 'DELETE', {}); await refresh(); }
      catch (error) { setMessage(error instanceof Error ? error.message : 'Не удалось убрать товар.'); }
    }}>Убрать товар</button>
    {message && <p role="alert">{message}</p>}
  </article>;
}

export function AdminScreen() {
  const [data, setData] = useState<CatalogState>();
  const [type, setType] = useState<ProductType>('beat');
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const refresh = async () => {
    setData(await request<CatalogState>());
    setError('');
  };
  useEffect(() => {
    void refresh().catch(error => setError(error instanceof Error ? error.message : 'Каталог недоступен.'));
  }, []);
  const product = data?.products.find(item => item.id === selected);
  return <main className="shell account-page admin-page">
    <h1>Управление каталогом</h1>
    {error ? <p className="account-feedback error" role="alert">{error}</p> : !data ? <p role="status">Загружаем товары…</p> :
      <div className="admin-layout">
        <aside>
          <h2>Товары</h2>
          <ul className="admin-list">{data.products.map(item => <li key={item.id}><button className="account-link" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>{item.title}</button></li>)}</ul>
          <button className="button" onClick={() => setSelected('')}>Новый товар</button>
        </aside>
        {product ? <Editor key={product.id} product={product} maxBytes={data.maxBytes} refresh={refresh} /> :
          <section className="account-panel admin-editor"><h2>Новый товар</h2>
            <Action label="Создать черновик" submit={async fields => {
              const created = await request<{ id: string }>('', 'POST', { ...Object.fromEntries(fields), type });
              await refresh();
              setSelected(created.id);
            }}>
              <label>Тип <select value={type} onChange={event => setType(event.target.value as ProductType)}>
                <option value="beat">Бит</option><option value="drumkit">Драмкит</option>
              </select></label>
              <label>Адрес карточки <input name="slug" pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="new-beat" required maxLength={120} /></label>
              <Fields beat={type === 'beat'} />
            </Action>
          </section>}
      </div>}
  </main>;
}
