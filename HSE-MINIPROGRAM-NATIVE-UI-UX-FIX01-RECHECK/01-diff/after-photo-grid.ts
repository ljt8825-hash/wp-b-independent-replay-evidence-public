import { uploadPhoto } from '../../utils/request'

interface PhotoItem {
  path: string
  token: string
}

type PendingStatus = 'uploading' | 'done' | 'failed'

interface PendingItem {
  /** 组件内部稳定唯一标识：同一路径重复选择、同页多个 photo-grid 也不会冲突 */
  id: string
  path: string
  status: PendingStatus
}

/** 待处理项序号：只用于组件内部定位，不进入父页面数据，也不改变 change 事件结构 */
let pendingSeq = 0

function nextPendingId(): string {
  pendingSeq += 1
  return 'pg-' + Date.now().toString(36) + '-' + pendingSeq
}

Component({
  properties: {
    /** [{ path, token }] 已选照片；token 由组件上传完成后回填 */
    photos: { type: Array, value: [] as PhotoItem[] },
    max: { type: Number, value: 3 },
    tips: { type: String, value: '' },
    disabled: { type: Boolean, value: false },
  },
  data: {
    uploading: false,
    /** 本次批次中每张照片的状态（仅本地展示，不进入父页面数据） */
    pending: [] as PendingItem[],
    progress: '',
  },
  methods: {
    /** 还能再选几张：已进入父页面的照片 + 未处理完的待处理项都占名额 */
    remainCount(): number {
      const photos = (this.properties.photos || []) as PhotoItem[]
      const max = Number(this.properties.max) || 3
      return max - photos.length - this.data.pending.length
    },

    onAdd() {
      if (this.properties.disabled || this.data.uploading) return
      const remain = this.remainCount()
      if (remain <= 0) return
      wx.showActionSheet({
        itemList: ['拍照', '从相册选择'],
        success: (res) => {
          this.pick(res.tapIndex === 0 ? 'camera' : 'album', remain)
        },
      })
    },

    pick(source: 'camera' | 'album', remain: number) {
      wx.chooseMedia({
        count: remain,
        mediaType: ['image'],
        sourceType: [source],
        sizeType: ['compressed'],
        success: (res) => {
          // 选图期间状态可能已变化（开始上传、被禁用、名额被占），以此刻为准再校验一次
          if (this.properties.disabled || this.data.uploading) return
          const fresh = this.remainCount()
          if (fresh <= 0) return
          const paths = (res.tempFiles || []).map((f) => f.tempFilePath).slice(0, fresh)
          this.uploadAll(paths)
        },
      })
    },

    async uploadAll(paths: string[]) {
      if (!paths.length || this.properties.disabled || this.data.uploading) return
      const total = paths.length
      let processed = 0
      const batch: PendingItem[] = paths.map((path) => ({
        id: nextPendingId(),
        path,
        status: 'uploading' as PendingStatus,
      }))
      // 之前批次遗留的失败项原样保留，不被新批次覆盖
      const existing = this.data.pending.filter((p) => p.status === 'failed')
      this.setData({
        uploading: true,
        pending: existing.concat(batch),
        progress: '上传中 0/' + total,
      })
      wx.showLoading({ title: '照片上传中', mask: true })
      const added: PhotoItem[] = []
      for (const item of batch) {
        try {
          const token = await uploadPhoto(item.path)
          added.push({ path: item.path, token })
          this.markPending(item.id, 'done')
        } catch (e: any) {
          this.markPending(item.id, 'failed')
        }
        // 进度按“已处理张数”计（成功 + 失败），保证显示与实际处理数量一致
        processed += 1
        this.setData({ progress: '上传中 ' + processed + '/' + total })
      }
      wx.hideLoading()
      // 仅保留失败项（可在网格中重试或独立删除），成功项交给父页面
      const pending = this.data.pending.filter((p) => p.status === 'failed')
      this.setData({ uploading: false, pending, progress: '' })
      if (added.length) {
        const base = ((this.properties.photos || []) as PhotoItem[]).slice()
        this.triggerEvent('change', { photos: base.concat(added) })
      }
      if (pending.length) {
        wx.showToast({ title: '有照片上传失败，可点击重试或删除', icon: 'none' })
      }
    },

    /** 按稳定 id 更新单个待处理项，重复本地路径互不影响 */
    markPending(id: string, status: PendingStatus) {
      const pending = this.data.pending.map((p) => (p.id === id ? { id: p.id, path: p.path, status } : p))
      this.setData({ pending })
    },

    async retryItem(e: any) {
      if (this.properties.disabled || this.data.uploading) return
      const id = String((e.currentTarget.dataset && e.currentTarget.dataset.id) || '')
      const item = this.data.pending.find((p) => p.id === id)
      if (!item || item.status !== 'failed') return
      this.setData({ uploading: true, progress: '上传中 0/1' })
      this.markPending(id, 'uploading')
      wx.showLoading({ title: '照片上传中', mask: true })
      try {
        const token = await uploadPhoto(item.path)
        wx.hideLoading()
        const pending = this.data.pending.filter((p) => p.id !== id)
        this.setData({ uploading: false, pending, progress: '' })
        const base = ((this.properties.photos || []) as PhotoItem[]).slice()
        this.triggerEvent('change', { photos: base.concat([{ path: item.path, token }]) })
      } catch (err: any) {
        wx.hideLoading()
        // 重试失败：继续保留原失败项（id 不变，可再次重试或删除）
        this.markPending(id, 'failed')
        this.setData({ uploading: false, progress: '' })
        wx.showToast({ title: (err && err.message) || '照片上传失败', icon: 'none' })
      }
    },

    /** 删除失败照片：只移除组件内部待处理项，释放名额，不触发 change，不影响父页面已上传照片 */
    onRemovePending(e: any) {
      // 整个组件上传期间（新批次/重试进行中）禁止删除任何待处理项，包括上一批遗留的失败项
      if (this.properties.disabled || this.data.uploading) return
      const id = String((e.currentTarget.dataset && e.currentTarget.dataset.id) || '')
      const item = this.data.pending.find((p) => p.id === id)
      if (!item || item.status !== 'failed') return
      const pending = this.data.pending.filter((p) => p.id !== id)
      this.setData({ pending })
    },

    onRemove(e: any) {
      // 上传进行中不允许删除父页面已上传照片，避免与批次回写交错
      if (this.properties.disabled || this.data.uploading) return
      const index = Number(e.currentTarget.dataset.index)
      const photos = ((this.properties.photos || []) as PhotoItem[]).slice()
      photos.splice(index, 1)
      this.triggerEvent('change', { photos })
    },

    onPreview(e: any) {
      const index = Number(e.currentTarget.dataset.index)
      const photos = (this.properties.photos || []) as PhotoItem[]
      const urls = photos.map((p) => p.path).filter(Boolean)
      if (!urls.length) return
      wx.previewImage({ urls, current: photos[index] ? photos[index].path : urls[0] })
    },
  },
})
