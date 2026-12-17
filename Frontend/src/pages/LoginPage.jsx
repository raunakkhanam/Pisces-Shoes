import React, { useState, useRef } from 'react';
import { useNavigate, Link, useSearchParams } from 'react-router-dom';
import { useApp } from '../context/AppContext';
import { ArrowLeft, Edit2, Loader2 } from 'lucide-react';
import toast from '../utils/toast';
import analytics from '../utils/analytics';
import { captureReferralFromUrl, getPendingReferralCode, setPendingReferralCode, clearPendingReferralCode, REFERRAL_RECOVERED_EVENT } from '../utils/referral';


const API_URL = `${import.meta.env.VITE_API_URL || 'http://localhost:5000'}/auth`;

export default function LoginPage() {
  const navigate = useNavigate();
  const { setUser, systemSettings } = useApp();
  const [searchParams] = useSearchParams();

  // Referral code from the shared link (?ref=CODE), or one captured earlier on any page
  const getInitialRefCode = () =>
    captureReferralFromUrl(`?${searchParams.toString()}`) || getPendingReferralCode();

  // Phone + OTP states
  const [phoneNumber, setPhoneNumber] = useState(() => {
    return sessionStorage.getItem('tempLoginPhone') || '';
  });
  const [fullName, setFullName] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [isNewUser, setIsNewUser] = useState(false);
  const [referralCode, setReferralCode] = useState(getInitialRefCode);

  // iOS first launch: the deferred referral code can arrive after this page has opened
  React.useEffect(() => {
    const onRecovered = (e) => setReferralCode((current) => current || e.detail);
    window.addEventListener(REFERRAL_RECOVERED_EVENT, onRecovered);
    return () => window.removeEventListener(REFERRAL_RECOVERED_EVENT, onRecovered);
  }, []);

  // 6-digit OTP state. A single real input sits on top of the 6 visual boxes so focus
  // never has to jump between inputs — on iOS PWAs that jump dismisses the keyboard.
  const [otp, setOtp] = useState('');
  const [otpFocused, setOtpFocused] = useState(false);
  const otpInputRef = useRef(null);

  const [signInError, setSignInError] = useState('');
  const [signInSuccess, setSignInSuccess] = useState('');

  // Resend OTP cooldown timer (seconds remaining before "Resend" becomes clickable again)
  const [resendCooldown, setResendCooldown] = useState(0);

  // Autofocus the first digit input when OTP screen is loaded
  React.useEffect(() => {
    if (otpSent) {
      setTimeout(() => {
        otpInputRef.current?.focus();
      }, 100);
    }
  }, [otpSent]);

  // Tick the resend cooldown down every second
  React.useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => {
      setResendCooldown((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const handleSendOtp = async (e) => {
    e.preventDefault();
    if (loading) return;
    if (!phoneNumber.trim() || phoneNumber.length < 10) {
      setSignInError('Please enter a valid 10-digit phone number');
      toast.info('Please enter a valid 10-digit phone number');
      return;
    }

    setSignInError('');
    setLoading(true);

    try {
      const res = await fetch(`${API_URL}/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneNumber })
      });

      const data = await res.json();

      if (!res.ok || !data.success) {
        const errorMsg = data.message || 'Failed to send OTP';
        setSignInError(errorMsg);
        toast.error(errorMsg);
        return;
      }

      setOtpSent(true);
      setIsNewUser(!!data.isNewUser);
      setResendCooldown(data.resendCooldownSeconds || 30);
      const successMsg = data.isNewUser
        ? '✨ New account created! Enter the OTP.'
        : '📱 OTP sent successfully!';
      setSignInSuccess(successMsg);
      toast.success(successMsg);
    } catch (err) {
      console.error(err);
      const errorMsg = 'Could not connect to server. Is backend running?';
      setSignInError(errorMsg);
      toast.error(errorMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleOtpChange = (value) => {
    setOtp(value.replace(/\D/g, '').slice(0, 6));
    setSignInError('');
  };

  const handleVerifyOtpAndLogin = async (e) => {
    e.preventDefault();
    if (loading) return;
    const fullOtp = otp;

    if (fullOtp.length < 6) {
      setSignInError('Please enter the complete 6-digit OTP');
      toast.info('Please enter the complete 6-digit OTP');
      return;
    }

    if (isNewUser && !fullName.trim()) {
      setSignInError('Please enter your full name');
      toast.info('Please enter your full name');
      return;
    }

    setLoading(true);
    setSignInError('');

    try {
      const res = await fetch(`${API_URL}/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          phone: phoneNumber, 
          otp: fullOtp, 
          referralCode: referralCode?.trim() || undefined,
          name: fullName?.trim() || undefined
        })
      });

      const data = await res.json();

      if (!res.ok || !data.success) {
        const errorMsg = data.message || 'OTP verification failed';
        setSignInError(errorMsg);
        toast.error(errorMsg);
        return;
      }

      // Store token and user info
      localStorage.setItem('userToken', data.token);
      localStorage.setItem('userInfo', JSON.stringify(data.user));
      localStorage.setItem('isLoggedIn', 'true');
      sessionStorage.removeItem('tempLoginPhone');
      clearPendingReferralCode();
      if (data.referralError) {
        toast.info('Referral code could not be applied, but your account is ready.');
      }

      // Track analytics signup/login
      if (data.isNewUser) {
        analytics.track('signup', 'auth', { method: 'phone' });
      } else {
        analytics.track('login', 'auth', { method: 'phone' });
      }

      // Update app context
      if (setUser) {
        setUser({
          id: data.user._id || data.user.id || null,
          name: data.user.name || fullName.trim() || null,
          phone: `+91 ${phoneNumber}`,
          email: data.user.email || null,
          gender: data.user.gender || null,
          dob: data.user.dob || null,
          joined: `Member since ${new Date(data.user.joinedAt || Date.now()).toLocaleString('default', { month: 'long', year: 'numeric' })}`
        });
      }

      toast.success(data.message || 'Login successful!');
      navigate('/');
    } catch (err) {
      console.error(err);
      const errorMsg = 'Could not connect to server. Is backend running?';
      setSignInError(errorMsg);
      toast.error(errorMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0 || loading) return;
    setOtp('');
    setSignInError('');
    setSignInSuccess('');
    setLoading(true);

    try {
      const res = await fetch(`${API_URL}/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneNumber })
      });
      const data = await res.json();

      if (res.status === 429) {
        // Server-enforced cooldown (e.g. a second tab bypassing the local timer) — sync to it
        setResendCooldown(data.secondsRemaining || 30);
        setSignInError(data.message || 'Please wait before requesting another OTP.');
        return;
      }

      if (data.success) {
        setSignInSuccess('📱 New OTP sent!');
        setResendCooldown(data.resendCooldownSeconds || 30);
      } else {
        setSignInError(data.message || 'Failed to resend OTP');
      }
    } catch {
      setSignInError('Server error. Try again.');
    } finally {
      setLoading(false);
      otpInputRef.current?.focus();
    }
  };

  // SVG Leaf Overlay background
  const renderLeafOverlay = () => (
    <div className="absolute inset-0 opacity-15 pointer-events-none select-none z-0">
      <svg className="w-full h-full" viewBox="0 0 100 100" preserveAspectRatio="none">
        <path d="M10,20 Q20,5 40,20 Q60,35 45,60 Q30,85 10,20 Z" fill="rgba(255,255,255,0.3)" />
        <path d="M75,10 Q90,5 95,25 Q100,45 85,55 Q70,65 75,10 Z" fill="rgba(255,255,255,0.3)" />
        <path d="M5,70 Q25,65 30,80 Q35,95 15,98 Q-5,100 5,70 Z" fill="rgba(255,255,255,0.3)" />
        <path d="M80,75 Q95,70 98,85 Q100,100 85,98 Q70,95 80,75 Z" fill="rgba(255,255,255,0.3)" />
      </svg>
    </div>
  );



  return (
    <div className="min-h-[100dvh] w-full md:max-w-md md:mx-auto flex flex-col relative bg-[#F8F9FD] md:shadow-2xl md:border-x md:border-white/10">

      {/* Curved Orange top banner */}
      <div className="relative h-52 shrink-0 bg-gradient-to-br from-orange-50 via-amber-100 to-orange-200 flex flex-col items-center justify-center pt-4">
        {renderLeafOverlay()}

        {/* Back to Home or Back to Phone Input */}
        <button
          onClick={() => {
            if (otpSent) {
              setOtpSent(false);
              setOtp('');
              setSignInError('');
              setSignInSuccess('');
            } else {
              navigate('/');
            }
          }}
          className="absolute top-6 left-4 w-9 h-9 bg-black/5 backdrop-blur-sm border border-black/10 rounded-full flex items-center justify-center text-slate-700 active:scale-90 transition-all z-20 cursor-pointer shadow-sm hover:bg-black/10"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>

        {/* Logo Container */}
        <div className="relative z-10 h-24 max-w-[68%] flex items-center justify-center mb-6 animate-fade-in drop-shadow-xl">
          <img
            src="/pisces-logo.png"
            alt="Pisces Logo"
            className="h-full max-w-full w-auto object-contain drop-shadow-md"
            onError={(e) => { e.target.style.display = 'none'; }}
          />
        </div>

        {/* Curved wave transition */}
        <svg className="absolute bottom-0 left-0 right-0 w-full h-12 fill-[#F8F9FD] pointer-events-none translate-y-[1px]" viewBox="0 0 1440 320" preserveAspectRatio="none">
          <path d="M0,192L80,181.3C160,171,320,149,480,165.3C640,181,800,235,960,240C1120,245,1280,203,1360,181.3L1440,160L1440,320L1360,320C1280,320,1120,320,960,320C800,320,640,320,480,320C320,320,160,320,80,320L0,320Z"></path>
        </svg>
      </div>

      {/* Main Content Area */}
      <div className="bg-[#F8F9FD] px-8 pb-16 pt-4 flex-grow flex flex-col justify-start z-10 space-y-6">

        {!otpSent ? (
          /* ================================ */
          /* PHONE NUMBER INPUT SCREEN        */
          /* ================================ */
          <div className="space-y-6 animate-fade-in">
            {/* Form Header */}
            <div className="space-y-1">
              <h2 className="text-2xl font-extrabold text-[#02006c]">Sign In / Register</h2>
              <p className="text-[10px] text-slate-500 font-bold">Sign in to your Registered Account</p>
              <div className="w-6 h-0.75 bg-[#0B132B] rounded-full mt-1.5"></div>
            </div>

            {/* Welcome coins promo */}
            <div className="flex items-center gap-2 bg-[#0B132B] text-amber-400 rounded-xl px-3 py-2.5 shadow-md">
              <span className="text-lg animate-pulse">🪙</span>
              <p className="text-[11px] font-extrabold uppercase tracking-wide">
                Login & Get {systemSettings?.welcomeBonusCoins || 1000} Coins in your App Wallet
                <span className="text-amber-400/60 font-bold normal-case"> *T&C apply</span>
              </p>
            </div>

            <form onSubmit={handleSendOtp} className="space-y-4 pt-2">
              <div className="space-y-1 text-left">
                <label className="text-sm font-syne font-black text-slate-700 uppercase tracking-widest">Phone Number</label>
                <div className="flex gap-2 border-b-2 border-white/10 focus-within:border-[#0B132B] transition-colors py-2">
                  <span className="text-lg text-[#02006c] font-black pr-2 border-r-2 border-white/10 flex items-center select-none">+91</span>
                  <input
                    type="tel"
                    placeholder="Enter 10-digit number"
                    value={phoneNumber}
                    onChange={(e) => {
                      const cleaned = e.target.value.replace(/\D/g, '').slice(0, 10);
                      setPhoneNumber(cleaned);
                      sessionStorage.setItem('tempLoginPhone', cleaned);
                      setSignInError('');
                    }}
                    className="w-full text-lg text-[#02006c] font-bold outline-none placeholder-slate-300 bg-transparent"
                  />
                </div>
              </div>

              {signInError && (
                <p className="text-[9px] text-rose-500 font-extrabold px-1 pt-1">{signInError}</p>
              )}

              <div className="pt-4">
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full bg-gradient-to-r from-orange-400 to-[#1A2542] hover:scale-[1.01] active:scale-95 disabled:opacity-60 text-white text-[10px] font-black py-3.5 rounded-full tracking-wider shadow-md shadow-gold/10 transition-all cursor-pointer text-center uppercase flex items-center justify-center gap-2"
                >
                  {loading ? <><Loader2 size={14} className="animate-spin" /> Sending...</> : 'Send OTP'}
                </button>
              </div>

              <div className="text-center pt-2 text-[10px] text-slate-500 font-bold leading-relaxed max-w-xs mx-auto">
                By continuing, you agree to our{' '}
                <Link to="/privacy" className="text-[#1A2542] hover:underline">Privacy Policy</Link>
                {' '}and{' '}
                <Link to="/terms" className="text-[#1A2542] hover:underline">Terms & Conditions</Link>.
              </div>
            </form>
          </div>
        ) : (
          /* ================================ */
          /* OTP VERIFICATION SCREEN (6-digit)*/
          /* ================================ */
          <div className="space-y-6 animate-fade-in">
            {/* Form Header */}
            <div className="space-y-1">
              <h2 className="text-2xl font-extrabold text-[#02006c]">Verify OTP</h2>
              <div className="flex items-center gap-2">
                <p className="text-[10px] text-slate-500 font-bold">Code sent to +91 {phoneNumber}</p>
                <button
                  onClick={() => {
                    setOtpSent(false);
                    setOtp('');
                    setSignInError('');
                  }}
                  className="p-1 rounded-full bg-surface hover:bg-surface transition-colors text-slate-500"
                >
                  <Edit2 className="w-3 h-3" />
                </button>
              </div>
              <div className="w-6 h-0.75 bg-[#0B132B] rounded-full mt-1.5"></div>
            </div>

            <form onSubmit={handleVerifyOtpAndLogin} className="flex flex-col gap-2 pt-4">
              <div className="space-y-3 text-left">
                <label className="text-sm font-syne font-black text-slate-700 uppercase tracking-widest text-center block">
                  Enter 6-Digit OTP
                </label>

                {/* 6 Box OTP Input — one transparent input overlays the boxes */}
                <div className="relative flex justify-center gap-2">
                  {Array.from({ length: 6 }).map((_, index) => {
                    const isActive = otpFocused && index === Math.min(otp.length, 5);
                    return (
                      <div
                        key={index}
                        className={`w-10 rounded-xl border-2 bg-surface flex items-center justify-center text-xl font-black text-[#02006c] transition-all shadow-sm ${isActive ? 'border-[#0B132B] ring-2 ring-orange-100' : 'border-white/10'}`}
                        style={{ height: '52px' }}
                      >
                        {otp[index] || ''}
                      </div>
                    );
                  })}
                  <input
                    ref={otpInputRef}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    maxLength={6}
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    aria-label="Enter 6-digit OTP"
                    value={otp}
                    onChange={(e) => handleOtpChange(e.target.value)}
                    onFocus={() => setOtpFocused(true)}
                    onBlur={() => setOtpFocused(false)}
                    className="absolute inset-0 w-full h-full bg-transparent text-transparent caret-transparent outline-none border-0 selection:bg-transparent"
                    style={{ fontSize: '16px' }}
                  />
                </div>
              </div>

              {isNewUser && (
                <div className="space-y-1 text-left pt-2">
                  <label className="text-[10px] font-syne font-black text-slate-700 uppercase tracking-widest">
                    Your Full Name <span className="text-rose-500 font-bold">*</span>
                  </label>
                  <input
                    type="text"
                    placeholder="Enter your full name"
                    value={fullName}
                    onChange={(e) => {
                      setFullName(e.target.value);
                      setSignInError('');
                    }}
                    required
                    maxLength={50}
                    className="w-full px-3 py-2 border-b-2 border-white/10 focus:border-[#0B132B] outline-none bg-transparent text-base font-bold text-[#02006c] transition-colors placeholder:font-normal placeholder:text-slate-400"
                  />
                </div>
              )}

              {(isNewUser || !!referralCode) && (
                <div className="space-y-1 text-left pt-2">
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-syne font-black text-slate-700 uppercase tracking-widest">
                      Referral Code <span className="text-slate-400 normal-case font-bold">(optional)</span>
                    </label>
                    {referralCode && (
                      <span className="text-[10px] font-bold text-emerald-600">
                        Applied ✓
                      </span>
                    )}
                  </div>
                  <input
                    type="text"
                    placeholder="Enter referral code"
                    value={referralCode}
                    onChange={(e) => {
                      const code = e.target.value.toUpperCase();
                      setReferralCode(code);
                      setPendingReferralCode(code);
                    }}
                    maxLength={12}
                    className="w-full px-3 py-2.5 border-b-2 border-white/10 focus:border-[#0B132B] outline-none bg-transparent text-base font-bold text-[#02006c] tracking-widest uppercase transition-colors"
                  />
                </div>
              )}

              {signInError && (
                <p className="text-[9px] text-rose-500 font-extrabold text-center px-1 pt-2">{signInError}</p>
              )}

              {signInSuccess && !signInError && (
                <p className="text-[9px] text-emerald-600 font-extrabold text-center px-1 pt-2">{signInSuccess}</p>
              )}

              <div className="mt-1">
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full bg-gradient-to-r from-orange-400 to-[#1A2542] hover:scale-[1.01] active:scale-95 disabled:opacity-60 text-white text-[10px] font-black py-3.5 rounded-full tracking-wider shadow-md shadow-gold/10 transition-all cursor-pointer text-center uppercase flex items-center justify-center gap-2"
                >
                  {loading ? <><Loader2 size={14} className="animate-spin" /> Verifying...</> : 'Verify & Sign In'}
                </button>
              </div>

              <div className="text-center mt-1">
                {resendCooldown > 0 ? (
                  <span className="text-[10px] font-extrabold text-slate-400 tracking-wide">
                    Resend OTP in 0:{resendCooldown.toString().padStart(2, '0')}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={handleResendOtp}
                    disabled={loading}
                    className="text-[10px] font-extrabold text-[#1A2542] hover:underline cursor-pointer tracking-wide disabled:opacity-50"
                  >
                    Resend Verification Code?
                  </button>
                )}
              </div>
            </form>
          </div>
        )}
      </div>

    </div>
  );
}
