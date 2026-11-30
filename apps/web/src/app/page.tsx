import { redirect } from 'next/navigation';

/** The link opens the sign-in page; it sends signed-in users on to their portal. */
export default function Home(): never {
  redirect('/login');
}
