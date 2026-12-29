import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserRouter, useNavigate } from 'react-router-dom'
import { LoginPage } from '../auth/LoginPage'

vi.mock('../auth/SessionContext', () => ({
  useSession: () => ({ status: 'anonymous', notice: null, login: async () => undefined }),
}))

// Package-level regression: these targets are not exposed as public HomeCloud input.
function NavigationProbe({ target, onError }: {
  target: string
  onError?: (error: unknown) => void
}) {
  const navigate = useNavigate()
  return <button onClick={() => {
    try {
      navigate(target)
    } catch (error) {
      if (!onError) throw error
      onError(error)
    }
  }}>Navigate</button>
}

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
})

describe('GHSA-wrjc-x8rr-h8h6 package navigation', () => {
  it.each(['/files', '/files/folders/7', '/files/trash'])('preserves internal target %s', (target) => {
    render(<BrowserRouter><NavigationProbe target={target} /></BrowserRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }))
    expect(window.location.pathname).toBe(target)
  })

  it.each(['//attacker.example', '/\\attacker.example', '\\/attacker.example', '\\\\attacker.example'])('keeps mixed-separator target %s on the current origin', (target) => {
    const originalUrl = window.location.href
    const historyLength = window.history.length
    const onError = vi.fn()
    render(<BrowserRouter><NavigationProbe target={target} onError={onError} /></BrowserRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'External navigation is not allowed' }),
    )
    expect(window.location.href).toBe(originalUrl)
    expect(window.history.length).toBe(historyLength)
  })
})

// Locally injected history state exercises the existing login surface; it is not
// evidence that a remote attacker can supply state.from in HomeCloud.
describe('HomeCloud login return navigation', () => {
  it.each([
    ['/files/folders/7', '/files/folders/7'],
    ['/files/trash', '/files/trash'],
    ['//attacker.example', '/files/home'],
    ['https://attacker.example', '/files/home'],
    ['/\\attacker.example', '/files/home'],
    ['\\/attacker.example', '/files/home'],
    ['\\\\attacker.example', '/files/home'],
    ['/\t/attacker.example', '/files/home'],
    ['/files/search?q=report&offset=20', '/files/search'],
  ])('handles local return state %s without leaving the origin', async (from, expected) => {
    const origin = window.location.origin
    window.history.replaceState({ usr: { from } }, '', '/login')
    render(<BrowserRouter><LoginPage /></BrowserRouter>)
    fireEvent.change(screen.getByLabelText('Электронная почта'), { target: { value: 'owner@example.com' } })
    fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }))
    await waitFor(() => expect(window.location.pathname).toBe(expected))
    expect(window.location.origin).toBe(origin)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
