export interface MenuItem {
  path: string
  name: string
  label: string
  icon: string
  component: () => Promise<any>
  ranchSection?: string
  adminOnly?: boolean
  showInNav?: boolean
}

export const menuRoutes: MenuItem[] = [
  ...[
    ['ranch', '', '总览'], ['ranch/personal', 'personal', '我的牧场'], ['ranch/illustrated', 'illustrated', '牧场图鉴'],
    ['ranch/mall', 'mall', '牧场商城'], ['ranch/friends', 'friends', '牧场好友'], ['ranch/activity', 'activity', '牧场活动'],
    ['ranch/strategy', '', '牧场策略'],
  ].map(([path, ranchSection, label]) => ({ path: path!, name: path!.replace(/\//g, '-'), ranchSection, label: label!,
    icon: 'i-carbon-pet-image-o', showInNav: false, component: () => import('@/views/RanchWorkspace.vue') })),
  {
    path: 'game-mall',
    name: 'game-mall',
    label: '游戏商城',
    icon: 'i-carbon-shopping-bag',
    showInNav: false,
    component: () => import('@/views/GameMall.vue'),
  },
  {
    path: '',
    name: 'dashboard',
    label: '首页',
    icon: 'i-carbon-chart-pie',
    component: () => import('@/views/Dashboard.vue'),
  },
  {
    path: 'friends',
    name: 'friends',
    label: '好友',
    icon: 'i-carbon-user-multiple',
    component: () => import('@/views/Friends.vue'),
  },
  {
    path: 'shop',
    name: 'shop',
    label: '商城',
    icon: 'i-carbon-shopping-cart',
    component: () => import('@/views/Shop.vue'),
  },
  {
    path: 'illustrated',
    name: 'illustrated',
    label: '图鉴',
    icon: 'i-carbon-book',
    component: () => import('@/views/Illustrated.vue'),
  },
  {
    path: 'activity',
    name: 'activity',
    label: '活动',
    icon: 'i-carbon-gift',
    component: () => import('@/views/Activities.vue'),
  },
  {
    path: 'solar-calendar',
    name: 'solar-calendar',
    label: '节令日历',
    icon: 'i-carbon-calendar',
    showInNav: false,
    component: () => import('@/views/Activities.vue'),
  },
  {
    path: 'analytics',
    name: 'analytics',
    label: '分析',
    icon: 'i-carbon-analytics',
    component: () => import('@/views/Analytics.vue'),
  },
  {
    path: 'settings',
    name: 'Settings',
    label: '设置',
    icon: 'i-carbon-settings',
    component: () => import('@/views/Settings.vue'),
  },
  {
    path: 'admin',
    name: 'admin',
    label: '后台',
    icon: 'i-carbon-settings-adjust',
    component: () => import('@/views/AdminPanel.vue'),
    adminOnly: true,
  },
]
