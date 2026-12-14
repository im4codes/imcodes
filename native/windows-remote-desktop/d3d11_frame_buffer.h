#ifndef IMCODES_REMOTE_DESKTOP_D3D11_FRAME_BUFFER_H_
#define IMCODES_REMOTE_DESKTOP_D3D11_FRAME_BUFFER_H_

#include <d3d11.h>
#include <d3d11_4.h>

#include "api/video/video_frame_buffer.h"

namespace imcodes::rd {

// Queries `ID3D11Multithread` on the immediate `ID3D11DeviceContext` (the
// Microsoft-documented target), enables multithread protection, and confirms
// via `GetMultithreadProtected()` that protection is active. Callers must not
// share `context` across capture/readback/encode threads unless this returns
// true.
inline bool EnsureD3D11MultithreadProtected(
    ID3D11DeviceContext* context) noexcept {
  if (!context) return false;
  ID3D11Multithread* multithread = nullptr;
  if (FAILED(context->QueryInterface(__uuidof(ID3D11Multithread),
                                     reinterpret_cast<void**>(&multithread))) ||
      !multithread) {
    return false;
  }
  multithread->SetMultithreadProtected(TRUE);
  const bool enabled = (multithread->GetMultithreadProtected() == TRUE);
  multithread->Release();
  return enabled;
}

// Exact non-RTTI identifier returned by `storage_representation()` so
// downstream sinks (e.g. MfH264Encoder) never cast arbitrary `Type::kNative`
// buffers unsafely under `-fno-rtti` / `/GR-`.
inline constexpr char kD3D11TextureBufferStorageTag[] =
    "imcodes_d3d11_bgra_texture_v1";

class D3D11TextureBufferInterface : public webrtc::VideoFrameBuffer {
 public:
  virtual ID3D11Device* d3d11_device() const noexcept = 0;
  virtual ID3D11DeviceContext* d3d11_context() const noexcept = 0;
  virtual ID3D11Texture2D* d3d11_texture() const noexcept = 0;
  virtual int texture_width() const noexcept = 0;
  virtual int texture_height() const noexcept = 0;
  virtual int rotation_degrees() const noexcept = 0;

 protected:
  ~D3D11TextureBufferInterface() override = default;
};

}  // namespace imcodes::rd

#endif  // IMCODES_REMOTE_DESKTOP_D3D11_FRAME_BUFFER_H_
