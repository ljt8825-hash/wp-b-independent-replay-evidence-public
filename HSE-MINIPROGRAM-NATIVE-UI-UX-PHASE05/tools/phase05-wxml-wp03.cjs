const fs = require('fs'); const path = require('path'); const root = process.argv[2]
const files = {
'pages/stat/stat.wxml': `<view class="ui-page ui-page-safe">
  <view class="ui-page-head">
    <view class="ui-page-title">{{title}}</view>
    <view class="ui-page-sub">{{subtitle}}</view>
  </view>

  <view class="ui-list">
    <view class="ui-card stat-item" wx:for="{{items}}" wx:key="index" data-id="{{item.id}}" bindtap="onTapItem">
      <view class="stat-top">
        <text class="ui-tag ui-tag-{{item.tagType}}">{{item.tag}}</text>
        <text class="stat-time">{{item.time}}</text>
      </view>
      <view class="stat-title">{{item.title}}</view>
      <view class="stat-sub" wx:if="{{item.sub}}">{{item.sub}}</view>
    </view>
  </view>

  <view class="ui-loading" wx:if="{{loading}}">加载中…</view>
  <view class="ui-state" wx:elif="{{error}}">
    <view class="ui-state-title">{{error}}</view>
    <view class="ui-state-desc">请稍后下拉刷新重试</view>
  </view>
  <view class="ui-loading" wx:elif="{{more}}">加载更多…</view>
  <view class="ui-loading" wx:elif="{{hasMore}}">上拉加载更多</view>
  <view class="ui-loading" wx:else>没有更多了</view>
</view>
`,
'pages/vio/vio.wxml': `<view class="ui-page ui-page-safe">
  <view class="ui-page-head">
    <view class="ui-page-title">选择三违行为</view>
    <view class="ui-page-sub">选中后进入违章人员选择</view>
  </view>

  <view class="ui-opt-grid vio-grid" wx:if="{{violations.length}}">
    <view
      class="ui-opt vio-item {{selected === item ? 'on' : ''}}"
      wx:for="{{violations}}"
      wx:key="*this"
      data-value="{{item}}"
      bindtap="onPick"
    >{{item}}</view>
  </view>

  <view class="ui-loading" wx:if="{{loading}}">加载中…</view>
  <view class="ui-state" wx:elif="{{error}}" bindtap="onRetry">
    <view class="ui-state-title">{{error}}</view>
    <view class="ui-state-desc">点击重试</view>
  </view>
</view>
`,
'pages/person/person.wxml': `<view class="ui-page ui-page-safe">
  <view class="ui-page-head">
    <view class="ui-page-title">{{title}}</view>
    <view class="ui-page-sub" wx:if="{{currentUnder}}">下级：{{currentUnder}}</view>
  </view>

  <view class="ui-card search-card">
    <view class="search">
      <input class="ui-input search-input" placeholder="按姓名 / 工号搜索" value="{{keyword}}" bindinput="onKeyword" bindconfirm="onSearch" />
      <view class="ui-btn ui-btn-primary search-btn" bindtap="onSearch">{{searching ? '…' : '搜索'}}</view>
    </view>
  </view>

  <block wx:if="{{results.length}}">
    <view class="ui-section-title">搜索结果</view>
    <view class="ui-row" wx:for="{{results}}" wx:key="index" data-index="{{index}}" data-scope="results" bindtap="onPick" hover-class="ui-hover-bg">
      <view class="ui-avatar">{{item.name[0]}}</view>
      <view class="ui-row-main">
        <view class="ui-row-title">{{item.name}}</view>
        <view class="ui-row-meta">{{item.meta}}</view>
      </view>
      <text class="ui-row-arrow">选择</text>
    </view>
  </block>

  <block wx:if="{{!results.length && view === 'towns'}}">
    <view class="ui-section-title">责任单位</view>
    <view class="ui-row" wx:for="{{towns}}" wx:key="index" data-name="{{item.name}}" bindtap="openTown" hover-class="ui-hover-bg">
      <view class="ui-avatar avatar-town">{{item.name[0]}}</view>
      <view class="ui-row-main">
        <view class="ui-row-title">{{item.name}}</view>
        <view class="ui-row-meta">{{item.meta}}</view>
      </view>
      <text class="ui-row-arrow">›</text>
    </view>
  </block>

  <block wx:if="{{!results.length && view === 'townPeople'}}">
    <view class="ui-back" bindtap="backToTowns">‹ 返回责任单位</view>
    <view class="ui-section-title">{{townName}}</view>
    <view class="ui-row" wx:for="{{townPeople}}" wx:key="index" data-index="{{index}}" data-scope="town" bindtap="onPick" hover-class="ui-hover-bg">
      <view class="ui-avatar">{{item.name[0]}}</view>
      <view class="ui-row-main">
        <view class="ui-row-title">{{item.name}}</view>
        <view class="ui-row-meta">{{item.meta}}</view>
      </view>
      <text class="ui-row-arrow">选择</text>
    </view>
  </block>

  <block wx:if="{{!results.length && view === 'people'}}">
    <view class="ui-back" wx:if="{{currentUnder}}" bindtap="backToRoot">‹ 返回上一级</view>
    <view class="ui-section-title">直属人员</view>
    <view class="ui-row" wx:for="{{people}}" wx:key="index">
      <view class="ui-avatar">{{item.name[0]}}</view>
      <view class="ui-row-main" data-index="{{index}}" data-scope="people" bindtap="onPick">
        <view class="ui-row-title">{{item.name}}</view>
        <view class="ui-row-meta">{{item.meta}}</view>
      </view>
      <text class="drill" wx:if="{{mode === 'admin'}}" data-name="{{item.name}}" catchtap="loadUnder">下级 ›</text>
      <text class="ui-row-arrow" data-index="{{index}}" data-scope="people" bindtap="onPick">选择</text>
    </view>
  </block>

  <view class="ui-loading" wx:if="{{loading}}">加载中…</view>
  <view class="ui-state" wx:elif="{{error}}">
    <view class="ui-state-title">{{error}}</view>
  </view>
  <view class="ui-state" wx:elif="{{!results.length && !towns.length && !people.length && !townPeople.length}}">
    <view class="ui-state-title">暂无可选人员</view>
  </view>
</view>
`,
'pages/confirm/confirm.wxml': `<view class="ui-page ui-page-safe">
  <view class="ui-card">
    <view class="ui-card-head">三违行为</view>
    <view class="violation">{{violation}}</view>
  </view>

  <view class="ui-card person-card">
    <view class="ui-avatar p-avatar">{{person.name[0]}}</view>
    <view class="p-main">
      <view class="p-name">{{person.name}}</view>
      <view class="p-meta">{{person.job || '—'}}<text wx:if="{{person.team}}"> · {{person.team}}</text></view>
      <view class="p-meta" wx:if="{{person.tel}}">{{person.tel}}</view>
    </view>
    <view class="call" bindtap="onCall" wx:if="{{person.tel}}">拨号</view>
  </view>

  <view class="ui-card" wx:if="{{photos.length}}">
    <view class="ui-card-head">现场照片</view>
    <image class="shot" src="{{photos[0].path}}" mode="aspectFill" />
  </view>

  <view class="ui-card">
    <view class="ui-card-head">现在整改吗？</view>
    <button class="ui-btn ui-btn-primary" bindtap="onNow" loading="{{submitting}}">现在整改</button>
    <button class="ui-btn ui-btn-ghost" bindtap="onLater" loading="{{submitting}}">稍后整改</button>
    <view class="hint">选择「稍后整改」会先保存记录，可在「台账 · 我的整改」继续。</view>
  </view>
</view>
`,
'pages/rectify/rectify.wxml': `<view class="ui-page ui-page-safe">
  <view class="ui-card" wx:if="{{violation}}">
    <view class="ui-card-head">整改事项</view>
    <view class="violation">{{violation}}</view>
    <view class="rid">记录号 {{rid}}</view>
  </view>

  <view class="ui-card">
    <view class="ui-card-head">整改后照片（必填）</view>
    <photo-grid photos="{{photos}}" max="{{3}}" tips="拍下整改完成后的现场" bind:change="onPhotos" />
  </view>

  <view class="ui-card">
    <view class="ui-card-head">整改说明（选填）</view>
    <textarea class="ui-textarea" placeholder="补充整改情况" value="{{note}}" maxlength="200" bindinput="onNote" />
  </view>

  <view class="ui-card" wx:if="{{canTransfer}}">
    <view class="transfer-head" bindtap="openTransfer">
      <text class="ui-card-head transfer-title">转派给本作业中心人员</text>
      <text class="toggle">{{showTransfer ? '收起' : '展开'}}</text>
    </view>
    <view wx:if="{{showTransfer}}">
      <view class="sub-row" wx:for="{{subs}}" wx:key="index" data-index="{{index}}" bindtap="onTransfer">
        <view class="sub-main">
          <view class="sub-name">{{item.name}}</view>
          <view class="sub-meta">{{item.meta}}</view>
        </view>
        <text class="sub-arrow" wx:if="{{transferring}}">…</text>
        <text class="sub-arrow" wx:else>转派 ›</text>
      </view>
      <view class="ui-loading" wx:if="{{!subs.length}}">暂无可转派人员</view>
    </view>
  </view>

  <button class="ui-btn ui-btn-primary" bindtap="onSubmit" loading="{{submitting}}">提交整改</button>
</view>
`
}
for (const k of Object.keys(files)) { fs.writeFileSync(path.join(root, k), files[k]); console.log('WROTE ' + k) }
