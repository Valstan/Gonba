'use client'

import React, { useEffect, useRef, useState } from 'react'

import { startSidebarResize as startSidebarResizeCore } from './sidebarResize'

export type ViewMode = 'table' | 'list' | 'preview'
export type PreviewSize = 'sm' | 'md' | 'lg'
export type SortField = 'name' | 'created' | 'size' | 'type'
export type SortDirection = 'asc' | 'desc'

const clampSidebar = (value: number) => Math.min(520, Math.max(240, value))

export const useYadiskLayoutControls = () => {
  const [viewMode, setViewMode] = useState<ViewMode>('preview')
  const [previewSize, setPreviewSize] = useState<PreviewSize>('md')
  const [sortField, setSortField] = useState<SortField>('name')
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc')
  const [sidebarWidth, setSidebarWidth] = useState(300)

  const sidebarWidthRef = useRef(sidebarWidth)
  // Сниматель текущего перетаскивания (см. startSidebarResize): без него
  // незавершенный drag оставляет висеть слушатели и курсор 'col-resize'.
  const resizeCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth
  }, [sidebarWidth])

  useEffect(() => {
    const saved = window.localStorage.getItem('yadisk:view')
    if (saved === 'table' || saved === 'list' || saved === 'preview') {
      setViewMode(saved)
    }

    const savedPreviewSize = window.localStorage.getItem('yadisk:preview-size')
    if (savedPreviewSize === 'sm' || savedPreviewSize === 'md' || savedPreviewSize === 'lg') {
      setPreviewSize(savedPreviewSize)
    }

    const savedSidebarWidth = Number(window.localStorage.getItem('yadisk:sidebar-width') || 300)
    if (Number.isFinite(savedSidebarWidth)) {
      setSidebarWidth(clampSidebar(savedSidebarWidth))
    }

    const savedSortField = window.localStorage.getItem('yadisk:sort-field')
    if (savedSortField === 'name' || savedSortField === 'created' || savedSortField === 'size' || savedSortField === 'type') {
      setSortField(savedSortField)
    }

    const savedSortDirection = window.localStorage.getItem('yadisk:sort-direction')
    if (savedSortDirection === 'asc' || savedSortDirection === 'desc') {
      setSortDirection(savedSortDirection)
    }
  }, [])

  useEffect(() => {
    window.localStorage.setItem('yadisk:view', viewMode)
  }, [viewMode])

  useEffect(() => {
    window.localStorage.setItem('yadisk:preview-size', previewSize)
  }, [previewSize])

  useEffect(() => {
    window.localStorage.setItem('yadisk:sort-field', sortField)
  }, [sortField])

  useEffect(() => {
    window.localStorage.setItem('yadisk:sort-direction', sortDirection)
  }, [sortDirection])

  // Размонтирование во время перетаскивания: снимаем слушатели и возвращаем
  // курсор/выделение. Раньше они оставались висеть (см. startSidebarResize).
  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.()
    }
  }, [])

  const startSidebarResize = (event: React.MouseEvent<HTMLDivElement>) => {
    if (window.innerWidth < 980) return
    event.preventDefault()
    // Незавершенное перетаскивание (например, прошлое окно закрылось до
    // mouseup) закрываем сразу: иначе останется висеть слушатель и курсор.
    resizeCleanupRef.current?.()

    resizeCleanupRef.current = startSidebarResizeCore({
      startX: event.clientX,
      startWidth: sidebarWidthRef.current,
      clamp: clampSidebar,
      onWidth: setSidebarWidth,
      env: {
        addListener: (type, listener) =>
          window.addEventListener(type, listener as EventListener),
        removeListener: (type, listener) =>
          window.removeEventListener(type, listener as EventListener),
        setCursor: (value) => {
          document.body.style.cursor = value
        },
        setUserSelect: (value) => {
          document.body.style.userSelect = value
        },
        persistWidth: (width) => {
          window.localStorage.setItem('yadisk:sidebar-width', String(width))
        },
      },
    })
  }

  return {
    viewMode,
    setViewMode,
    previewSize,
    setPreviewSize,
    sortField,
    setSortField,
    sortDirection,
    setSortDirection,
    sidebarWidth,
    setSidebarWidth,
    startSidebarResize,
  }
}
