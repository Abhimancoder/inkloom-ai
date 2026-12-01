import { useState } from 'react'
import { Lock, Mail, ShieldCheck, X, AlertCircle } from 'lucide-react'
import { loginUser } from '../services/api'

export default function LoginModal({ isOpen, onClose, onLoginSuccess, initialNotice = '' }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(initialNotice || '')

  if (!isOpen) return null

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!email.trim() || !password) {
      setError('Please enter your email address and password.')
      return
    }
    if (loading) return

    setLoading(true)
    setError('')
    try {
      const session = await loginUser({ email: email.trim(), password })
      if (session?.user) {
        setPassword('')
        onLoginSuccess(session.user)
        onClose()
      } else {
        setError('Sign-in succeeded without a valid user session.')
      }
    } catch (err) {
      const msg =
        err?.response?.data?.error ||
        err?.friendlyMessage ||
        err?.message ||
        'Unable to sign in. Verify backend connectivity and credentials.'
      setError(msg)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="login-modal-title"
    >
      <div className="bg-white rounded-2xl border border-gray-100 shadow-2xl max-w-md w-full overflow-hidden">
        <div className="bg-[#142B4A] px-6 py-4 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-[#176B59] flex items-center justify-center">
              <ShieldCheck className="w-4 h-4 text-white" />
            </span>
            <div>
              <h2 id="login-modal-title" className="text-base font-bold leading-tight">
                Sign In to Inkloom Studio
              </h2>
              <p className="text-[11px] text-white/70">
                Server-verified RBAC &amp; MongoDB Atlas persistence
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sign-in modal"
            className="p-1.5 rounded-lg text-white/70 hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {error && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-[#C62828] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label htmlFor="inkloom-login-email" className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1.5">
              Work Email
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                id="inkloom-login-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@company.com"
                disabled={loading}
                className="w-full pl-9 pr-3.5 py-2.5 rounded-lg border border-gray-200 text-sm text-[#202833] focus:outline-none focus:ring-2 focus:ring-[#142B4A]/20 focus:border-[#142B4A]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="inkloom-login-password" className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1.5">
              Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                id="inkloom-login-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                disabled={loading}
                className="w-full pl-9 pr-3.5 py-2.5 rounded-lg border border-gray-200 text-sm text-[#202833] focus:outline-none focus:ring-2 focus:ring-[#142B4A]/20 focus:border-[#142B4A]"
              />
            </div>
          </div>

          <p className="text-[11px] text-gray-500 leading-relaxed">
            Access tokens are stored in memory only; permissions and brand scopes are verified by the backend server.
          </p>

          <div className="flex items-center justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={loading}
              className="px-4 py-2 rounded-lg border border-gray-200 text-xs font-semibold text-gray-600 hover:bg-gray-50 cursor-pointer"
            >
              Continue Preview
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-5 py-2 rounded-lg bg-[#176B59] hover:bg-[#125345] disabled:opacity-60 text-white text-xs font-semibold shadow-xs cursor-pointer"
            >
              {loading ? 'Signing In...' : 'Sign In'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
