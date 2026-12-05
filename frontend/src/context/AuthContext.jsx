import React, { createContext, useContext, useState, useEffect } from 'react';
import { supabase } from '../lib/supabaseClient';

const AuthContext = createContext(null);

export const normalizeRole = (role) => {
  if (!role) return null;
  const lower = String(role).trim().toLowerCase();
  if (lower === 'company' || lower === 'brand') return 'brand';
  if (lower === 'influencer' || lower === 'creator') return 'influencer';
  return lower;
};

export const AuthProvider = ({ children }) => {
  const [session, setSession] = useState(null);
  const [user, setUser] = useState(null);
  const [role, setRole] = useState(null);
  const [loading, setLoading] = useState(true);

  // Sync session and role with 24-hour persistence
  const processSession = async (currentSession) => {
    const SESSION_DURATION_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const storedUserStr = localStorage.getItem('influenceai_user');
    const sessionExpiresStr = localStorage.getItem('influenceai_session_expires');

    if (!currentSession?.user) {
      // Check if user has an active session persisted in localStorage within the 24-hour window
      if (storedUserStr && (!sessionExpiresStr || now < Number(sessionExpiresStr))) {
        try {
          const parsedUser = JSON.parse(storedUserStr);
          if (!parsedUser.userId && parsedUser.id) parsedUser.userId = parsedUser.id;
          if (!parsedUser.id && parsedUser.userId) parsedUser.id = parsedUser.userId;

          const legacyRole = localStorage.getItem('influenceai_role') || parsedUser.role;
          const userRole = normalizeRole(parsedUser.canonicalRole || legacyRole) || (legacyRole === 'Influencer' ? 'influencer' : 'brand');

          parsedUser.role = legacyRole;
          parsedUser.canonicalRole = userRole;

          setUser(parsedUser);
          setRole(userRole);
          setSession({
            user: parsedUser,
            access_token: localStorage.getItem('influenceai_token') || ''
          });

          // Ensure session expiration is kept active for 24 hours
          if (!sessionExpiresStr) {
            localStorage.setItem('influenceai_session_expires', String(now + SESSION_DURATION_MS));
          }
          setLoading(false);
          return;
        } catch (_) {}
      }

      // Only clear if session has genuinely expired beyond 24 hours
      if (sessionExpiresStr && now >= Number(sessionExpiresStr)) {
        setSession(null);
        setUser(null);
        setRole(null);
        localStorage.removeItem('influenceai_user');
        localStorage.removeItem('influenceai_role');
        localStorage.removeItem('influenceai_token');
        localStorage.removeItem('influenceai_session_expires');
      }
      setLoading(false);
      return;
    }

    setSession(currentSession);
    const currentUser = currentSession.user;
    localStorage.setItem('influenceai_token', currentSession.access_token || '');
    localStorage.setItem('influenceai_session_expires', String(now + SESSION_DURATION_MS));

    // Determine role from user_metadata first
    let userRole = normalizeRole(currentUser.user_metadata?.role);

    // Fallback: check public.profiles or public.influencers or public.brands
    if (!userRole) {
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', currentUser.id)
          .maybeSingle();

        if (profile?.role) {
          userRole = normalizeRole(profile.role);
        } else {
          // Check brands table
          const { data: brand } = await supabase
            .from('brands')
            .select('id')
            .eq('user_id', currentUser.id)
            .maybeSingle();

          if (brand) {
            userRole = 'brand';
          } else {
            // Check influencers table
            const { data: infl } = await supabase
              .from('influencers')
              .select('id')
              .eq('user_id', currentUser.id)
              .maybeSingle();
            if (infl) {
              userRole = 'influencer';
            }
          }
        }
      } catch (err) {
        console.warn('Error fetching user role profile:', err.message);
      }
    }

    // Default to 'brand' if unresolved
    if (!userRole) {
      userRole = 'brand';
    }

    setRole(userRole);

    // Merge with any existing stored data to preserve name, avatar, userId, etc.
    const legacyRole = userRole === 'influencer' ? 'Influencer' : 'Company';
    let existingStored = {};
    if (storedUserStr) {
      try {
        existingStored = JSON.parse(storedUserStr);
      } catch (_) {}
    }

    const unifiedUser = {
      ...existingStored,
      id: currentUser.id,
      userId: currentUser.id,
      email: currentUser.email,
      role: legacyRole,
      canonicalRole: userRole,
      name:
        existingStored.name ||
        currentUser.user_metadata?.brandName ||
        currentUser.user_metadata?.fullName ||
        currentUser.user_metadata?.creatorName ||
        (userRole === 'brand' ? 'Brand Partner' : 'Creator'),
      creatorName:
        existingStored.creatorName ||
        currentUser.user_metadata?.creatorName ||
        currentUser.user_metadata?.fullName ||
        'Creator',
      brandName:
        existingStored.brandName ||
        currentUser.user_metadata?.brandName ||
        'Brand Partner',
      avatar: existingStored.avatar || currentUser.user_metadata?.avatar || '',
      thumbnail_url:
        existingStored.thumbnail_url ||
        existingStored.avatar ||
        currentUser.user_metadata?.thumbnail_url ||
        currentUser.user_metadata?.avatar ||
        '',
      metadata: currentUser.user_metadata,
    };

    setUser(unifiedUser);
    localStorage.setItem('influenceai_user', JSON.stringify(unifiedUser));
    localStorage.setItem('influenceai_role', legacyRole);
    setLoading(false);
  };

  useEffect(() => {
    // 1. Initial session load
    supabase.auth.getSession().then(({ data: { session: initSession } }) => {
      processSession(initSession);
    });

    // 2. Listen to auth state changes
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, currentSession) => {
      // If event is SIGNED_OUT, only clear if explicitly signed out (localStorage cleared)
      if (event === 'SIGNED_OUT') {
        const storedExpires = localStorage.getItem('influenceai_session_expires');
        const storedUser = localStorage.getItem('influenceai_user');
        if (storedUser && storedExpires && Date.now() < Number(storedExpires)) {
          // Token expired or network glitch, but local 24h session is still valid
          return;
        }
      }
      await processSession(currentSession);
    });

    return () => {
      subscription.unsubscribe();
    };
  }, []);

  const signUp = async ({ email, password, role: selectedRole, metadata = {} }) => {
    const canonicalRole = normalizeRole(selectedRole) || 'brand';
    const legacyRole = canonicalRole === 'influencer' ? 'Influencer' : 'Company';

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          role: canonicalRole,
          display_role: legacyRole,
          ...metadata,
        },
      },
    });

    if (error) throw error;

    if (data.user) {
      // Upsert into public.profiles for persistent role tracking
      try {
        await supabase.from('profiles').upsert({
          id: data.user.id,
          email: data.user.email,
          role: canonicalRole,
          updated_at: new Date().toISOString(),
        });
      } catch (profileErr) {
        console.warn('Could not upsert profile record:', profileErr.message);
      }
    }

    return data;
  };

  const signIn = async ({ email, password }) => {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) throw error;
    if (data.session) {
      await processSession(data.session);
    }
    return data;
  };

  const signOut = async () => {
    try {
      await supabase.auth.signOut();
    } catch (_) {}
    localStorage.removeItem('influenceai_user');
    localStorage.removeItem('influenceai_role');
    localStorage.removeItem('influenceai_token');
    localStorage.removeItem('influenceai_session_expires');
    setSession(null);
    setUser(null);
    setRole(null);
  };

  return (
    <AuthContext.Provider
      value={{
        session,
        user,
        role,
        loading,
        signUp,
        signIn,
        signOut,
        isAuthenticated: !!session?.user,
        isBrand: role === 'brand',
        isInfluencer: role === 'influencer',
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export default AuthContext;
