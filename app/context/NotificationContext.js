import React, {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import * as Notifications from 'expo-notifications';
import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';
import {
    getNotifications,
    markAllNotificationsRead as markAllReadRequest,
    markNotificationRead as markReadRequest,
} from '../api/account';
import { buildChatSocketUrl, getChatSocketTicket, getChatThreads } from '../api/chats';
import { useAuth } from './AuthContext';
import { getSession } from '../api/session';
import {
    createPushRegistrationMonitor,
    registerForPushNotifications,
    resetPushNotificationRegistration,
} from '../services/pushNotifications';

const NotificationContext = createContext(null);

const newestFirst = (items) => [...items].sort((first, second) => (
    new Date(second.created_at || 0).getTime() - new Date(first.created_at || 0).getTime()
));

const addOrReplaceNotification = (items, notification) => {
    if (!notification?.id) return items;
    const next = items.filter((item) => String(item.id) !== String(notification.id));
    return newestFirst([{ ...notification, is_read: Boolean(notification.is_read) }, ...next]);
};

export const NotificationProvider = ({ children }) => {
    const { isAuthenticated, user } = useAuth();
    const [notifications, setNotifications] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [liveConnected, setLiveConnected] = useState(false);
    const [pushStatus, setPushStatus] = useState('idle');
    const [unreadMessageCount, setUnreadMessageCount] = useState(0);
    const mounted = useRef(true);
    const pushMonitor = useRef(null);

    const refreshNotifications = useCallback(async (showLoading = false) => {
        if (!isAuthenticated) {
            setNotifications([]);
            return [];
        }

        if (showLoading) setLoading(true);
        try {
            const items = await getNotifications({ force: showLoading });
            if (mounted.current) {
                setNotifications(newestFirst(items));
                setError('');
            }
            return items;
        } catch (requestError) {
            if (mounted.current) setError(requestError.message || 'Notifications could not be loaded.');
            throw requestError;
        } finally {
            if (mounted.current && showLoading) setLoading(false);
        }
    }, [isAuthenticated]);

    const refreshUnreadMessages = useCallback(async () => {
        if (!isAuthenticated) {
            setUnreadMessageCount(0);
            return 0;
        }

        try {
            const data = await getChatThreads({ folder: 'unread', force: true });
            const count = Number(data.tabs?.unread || 0);
            if (mounted.current) setUnreadMessageCount(count);
            return count;
        } catch {
            // Keep the last known count during a temporary connection failure.
            return null;
        }
    }, [isAuthenticated]);

    const markRead = useCallback(async (notificationId) => {
        setNotifications((items) => items.map((item) => (
            String(item.id) === String(notificationId) ? { ...item, is_read: true } : item
        )));

        try {
            await markReadRequest(notificationId);
        } catch (requestError) {
            if (mounted.current) {
                setNotifications((items) => items.map((item) => (
                    String(item.id) === String(notificationId) ? { ...item, is_read: false } : item
                )));
                setError(requestError.message || 'Notification could not be marked as read.');
            }
            throw requestError;
        }
    }, []);

    const markAllRead = useCallback(async () => {
        const unreadIds = new Set(notifications.filter((item) => !item.is_read).map((item) => String(item.id)));
        setNotifications((items) => items.map((item) => ({ ...item, is_read: true })));

        try {
            await markAllReadRequest();
        } catch (requestError) {
            if (mounted.current) {
                setNotifications((items) => items.map((item) => (
                    unreadIds.has(String(item.id)) ? { ...item, is_read: false } : item
                )));
                setError(requestError.message || 'Notifications could not be marked as read.');
            }
            throw requestError;
        }
    }, [notifications]);

    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    useEffect(() => {
        Notifications.setBadgeCountAsync(unreadMessageCount).catch(() => {});
    }, [unreadMessageCount]);

    useEffect(() => {
        if (!isAuthenticated) return undefined;

        const readOpenedNotification = (response) => {
            const notificationId = response?.notification?.request?.content?.data?.notification_id;
            if (notificationId) markRead(notificationId).catch(() => {});
        };

        readOpenedNotification(Notifications.getLastNotificationResponse());
        const subscription = Notifications.addNotificationResponseReceivedListener(readOpenedNotification);
        return () => subscription.remove();
    }, [isAuthenticated, markRead]);

    useEffect(() => {
        if (!isAuthenticated) {
            setNotifications([]);
            setUnreadMessageCount(0);
            setError('');
            return undefined;
        }

        refreshNotifications(true).catch(() => {});
        refreshUnreadMessages().catch(() => {});
        const timer = setInterval(() => {
            refreshNotifications().catch(() => {});
            refreshUnreadMessages().catch(() => {});
        }, 30000);
        return () => clearInterval(timer);
    }, [isAuthenticated, refreshNotifications, refreshUnreadMessages]);

    useEffect(() => {
        if (!isAuthenticated) return undefined;

        const subscription = AppState.addEventListener('change', (state) => {
            if (state !== 'active') return;
            refreshNotifications().catch(() => {});
            refreshUnreadMessages().catch(() => {});
        });

        return () => subscription.remove();
    }, [isAuthenticated, refreshNotifications, refreshUnreadMessages]);

    const enablePushNotifications = useCallback(async (options = {}) => {
        const monitor = pushMonitor.current;
        if (!isAuthenticated || monitor?.userId !== String(user?.id)) return { status: 'signed_out' };
        return monitor.check({ manual: !options.silent, force: Boolean(options.force) });
    }, [isAuthenticated, user?.id]);

    useEffect(() => {
        if (!isAuthenticated || !user?.id) {
            resetPushNotificationRegistration({ signedOut: true });
            setPushStatus('idle');
            return undefined;
        }

        const userId = String(user.id);
        let active = true;
        const isCurrent = () => active && mounted.current && String(getSession()?.user?.id || '') === userId;
        const monitor = createPushRegistrationMonitor({
            register: (options) => registerForPushNotifications({ userId, ...options }),
            initialForeground: AppState.currentState === 'active',
            onChecking: ({ manual }) => {
                if (isCurrent()) setPushStatus((current) => (
                    manual || ['idle', 'error'].includes(current) ? 'registering' : current
                ));
            },
            onResult: (result) => {
                if (isCurrent()) setPushStatus(result.status);
            },
            onError: () => {
                if (isCurrent()) setPushStatus('error');
            },
        });
        pushMonitor.current = { userId, ...monitor };
        const appSubscription = AppState.addEventListener('change', (state) => {
            monitor.setForeground(state === 'active');
        });
        const unsubscribeNetwork = NetInfo.addEventListener((state) => {
            monitor.setOnline(state.isConnected !== false && state.isInternetReachable !== false);
        });
        const tokenSubscription = Notifications.addPushTokenListener(() => {
            monitor.check({ force: true }).catch(() => {});
        });
        monitor.check().catch(() => {});

        return () => {
            active = false;
            monitor.stop();
            appSubscription.remove();
            unsubscribeNetwork();
            tokenSubscription.remove();
            if (pushMonitor.current?.userId === userId) pushMonitor.current = null;
            resetPushNotificationRegistration();
        };
    }, [isAuthenticated, user?.id]);

    useEffect(() => {
        if (!isAuthenticated) return undefined;

        const receivedSubscription = Notifications.addNotificationReceivedListener(() => {
            refreshNotifications().catch(() => {});
            refreshUnreadMessages().catch(() => {});
        });
        return () => {
            receivedSubscription.remove();
        };
    }, [isAuthenticated, refreshNotifications, refreshUnreadMessages]);

    useEffect(() => {
        if (!isAuthenticated || !user?.is_verified) {
            setLiveConnected(false);
            return undefined;
        }

        let active = true;
        let socket;
        let reconnectTimer;

        const connect = async () => {
            try {
                const response = await getChatSocketTicket();
                if (!active || !response?.ticket) return;

                socket = new WebSocket(buildChatSocketUrl('/ws/notifications/', response.ticket));
                socket.onopen = () => {
                    if (active) setLiveConnected(true);
                };
                socket.onmessage = (event) => {
                    try {
                        const payload = JSON.parse(event.data);
                        if (payload.type === 'notification' && payload.notification && active) {
                            setNotifications((items) => addOrReplaceNotification(items, payload.notification));
                            if (['message', 'offer'].includes(payload.notification.notification_type)) {
                                refreshUnreadMessages().catch(() => {});
                            }
                        }
                    } catch {
                        // Ignore malformed socket messages and keep the connection alive.
                    }
                };
                socket.onerror = () => {
                    if (active) setLiveConnected(false);
                };
                socket.onclose = () => {
                    if (!active) return;
                    setLiveConnected(false);
                    reconnectTimer = setTimeout(connect, 6000);
                };
            } catch {
                if (!active) return;
                setLiveConnected(false);
                reconnectTimer = setTimeout(connect, 10000);
            }
        };

        connect();
        return () => {
            active = false;
            clearTimeout(reconnectTimer);
            socket?.close();
            setLiveConnected(false);
        };
    }, [isAuthenticated, refreshUnreadMessages, user?.id, user?.is_verified]);

    const value = useMemo(() => ({
        notifications,
        unreadCount: notifications.filter((item) => !item.is_read).length,
        unreadMessageCount,
        loading,
        error,
        liveConnected,
        pushStatus,
        refreshNotifications,
        refreshUnreadMessages,
        markRead,
        markAllRead,
        enablePushNotifications,
    }), [
        notifications,
        unreadMessageCount,
        loading,
        error,
        liveConnected,
        pushStatus,
        refreshNotifications,
        refreshUnreadMessages,
        markRead,
        markAllRead,
        enablePushNotifications,
    ]);

    return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
};

export const useNotifications = () => {
    const context = useContext(NotificationContext);
    if (!context) throw new Error('useNotifications must be used inside NotificationProvider.');
    return context;
};
