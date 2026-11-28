import { useEffect, useState, type FormEvent } from 'react';
import { maxPasswordLength, minPasswordLength, type Account } from '../shared/accounts';
import { Icon } from './ui';
import { OrderHistory } from './orders';
import './account.css';

interface SessionResponse { account: Account | null }
type AccountPage = '/register' | '/login' | '/profile';
export function isAccountPage(path: string): path is AccountPage {
  return path === '/login' || path === '/register' || path === '/profile';
}

async function accountRequest<T>(path: string, body?: Record<string, FormDataEntryValue | null>, signal?: AbortSignal) {
  const res = await fetch(`/api/account/${path}`, body === undefined ? { signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beatstore-Request': '1' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const result = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(result?.error || 'Не удалось выполнить действие. Повторите попытку.');
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

function message(error: unknown) {
  if (error instanceof TypeError) return 'Не удалось связаться с сервером. Проверьте соединение.';
  return error instanceof Error ? error.message : 'Не удалось выполнить действие.';
}

export function useAccount() {
  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void accountRequest<SessionResponse>('session', undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setAccount(result.account); })
      .catch(failure => { if (!controller.signal.aborted) setError(message(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [attempt]);
  return { account, loading, error, retry: () => setAttempt(previous => previous + 1) };
}

export function AccountScreen({ page, session }: { page: AccountPage; session: ReturnType<typeof useAccount> }) {
  const title = page === '/profile' ? 'Профиль' : page === '/register' ? 'Регистрация' : 'Вход';
  useEffect(() => { document.title = `${title} — Beatstore`; }, [title]);
  return (
    <main className="shell account-page">
      <a className="back-link" href="/#catalog"><Icon name="back" size={17} /> В каталог</a>
      <section className="account-panel" aria-labelledby="account-title">
        <h1 id="account-title">{title}<span className="heading-dot" aria-hidden="true">.</span></h1>
        {page === '/profile' ? <Profile session={session} /> : <AuthForm registration={page === '/register'} />}
      </section>
    </main>
  );
}

function AuthForm({ registration }: { registration: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const justRegistered = new URLSearchParams(window.location.search).get('registered') === '1';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const credentials = { email: fields.get('email'), password: fields.get('password') };
    setPending(true);
    setError('');
    try {
      if (registration) {
        await accountRequest('register', { ...credentials, name: fields.get('name') });
        window.location.assign('/login?registered=1');
      } else {
        await accountRequest('login', credentials);
        window.location.assign('/profile');
      }
    } catch (failure) {
      setError(message(failure));
      setPending(false);
    }
  }

  return <>
    {!registration && justRegistered && <p className="account-feedback" role="status">Аккаунт создан. Теперь можно войти.</p>}
    <form className="account-form" onSubmit={submit}>
      {registration && <label>Имя для лицензии <input name="name" autoComplete="name" maxLength={100} required /></label>}
      <label>Email <input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
      <label>Пароль <input name="password" type="password"
        autoComplete={registration ? 'new-password' : 'current-password'}
        minLength={registration ? minPasswordLength : undefined} maxLength={maxPasswordLength}
        aria-describedby={registration ? 'register-password-hint' : undefined} required /></label>
      {registration && <p id="register-password-hint" className="account-hint">Не менее {minPasswordLength} символов.</p>}
      {error && <p className="account-feedback error" role="alert">{error}</p>}
      <button className="button account-submit" disabled={pending}>
        {pending ? 'Подождите…' : registration ? 'Создать аккаунт' : 'Войти'}
        <Icon name="arrow" size={17} />
      </button>
    </form>
    <p className="account-alt">
      {registration ? 'Уже есть аккаунт? ' : 'Впервые здесь? '}
      <a href={registration ? '/login' : '/register'}>{registration ? 'Войти' : 'Зарегистрироваться'}</a>
    </p>
  </>;
}

function Profile({ session }: { session: ReturnType<typeof useAccount> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setPending(true);
    setError('');
    setNotice('');
    try {
      await accountRequest('password', { currentPassword: fields.get('currentPassword'), newPassword: fields.get('newPassword') });
      form.reset();
      setNotice('Пароль изменён. Остальные сеансы завершены.');
    } catch (failure) {
      setError(message(failure));
    } finally {
      setPending(false);
    }
  }

  async function signOut() {
    setPending(true);
    setError('');
    setNotice('');
    try {
      await accountRequest('logout', {});
      window.location.assign('/login');
    } catch (failure) {
      setError(message(failure));
      setPending(false);
    }
  }

  if (session.loading) return <p className="account-feedback" role="status">Загружаем профиль…</p>;
  if (session.error) return <>
    <p className="account-feedback error" role="alert">{session.error}</p>
    <button className="button" onClick={session.retry}>Попробовать снова</button>
  </>;
  if (!session.account) return <>
    <p className="account-feedback">Войдите, чтобы открыть профиль.</p>
    <a href="/login" className="button">Войти <Icon name="arrow" size={17} /></a>
  </>;

  return <>
    <dl className="account-details">
      <div><dt>Имя для лицензии</dt><dd>{session.account.name}</dd></div>
      <div><dt>Email</dt><dd>{session.account.email}</dd></div>
    </dl>
    <h2>Сменить пароль</h2>
    <form className="account-form" onSubmit={changePassword}>
      <label>Текущий пароль <input name="currentPassword" type="password" autoComplete="current-password" maxLength={maxPasswordLength} required /></label>
      <label>Новый пароль <input name="newPassword" type="password" autoComplete="new-password" minLength={minPasswordLength} maxLength={maxPasswordLength} aria-describedby="new-password-hint" required /></label>
      <p id="new-password-hint" className="account-hint">Не менее {minPasswordLength} символов.</p>
      <button className="button account-submit" disabled={pending}>Сохранить пароль <Icon name="arrow" size={17} /></button>
    </form>
    {notice && <p className="account-feedback" role="status">{notice}</p>}
    {error && <p className="account-feedback error" role="alert">{error}</p>}
    <button className="account-signout" type="button" disabled={pending} onClick={() => void signOut()}>Выйти</button>
    {session.account.role === 'buyer' && <OrderHistory />}
    {session.account.role === 'admin' && <p className="account-alt"><a href="/admin">Управление каталогом</a></p>}
  </>;
}
