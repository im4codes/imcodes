#include "third_party/imcodes_remote_desktop/display_capture.h"

#include <d3d11.h>
#include <d3d11_4.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cwchar>
#include <deque>
#include <iomanip>
#include <iterator>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "test/gtest.h"

namespace imcodes::rd {
namespace {

bool InventoryEnabled() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_RUN_DISPLAY_INVENTORY", value, std::size(value));
  return (length > 0 && length < std::size(value) && value[0] == L'1') ||
         std::wcsstr(GetCommandLineW(), L"--imcodes-display-inventory") !=
             nullptr;
}

bool CaptureLivenessEnabled() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_RUN_DISPLAY_CAPTURE_LIVENESS", value, std::size(value));
  return length > 0 && length < std::size(value) && value[0] == L'1';
}

bool RequireImcodesVirtualDisplay() {
  wchar_t value[8] = {};
  const DWORD length = GetEnvironmentVariableW(
      L"IMCODES_TEST_IMCODES_VIRTUAL_DISPLAY", value, std::size(value));
  return length > 0 && length < std::size(value) && value[0] == L'1';
}

class HoldingFrameSink final
    : public webrtc::VideoSinkInterface<webrtc::VideoFrame> {
 public:
  void OnFrame(const webrtc::VideoFrame& frame) override {
    last_buffer_ = frame.video_frame_buffer();
    if (hold_all_ && last_buffer_) held_.push_back(last_buffer_);
    frames_++;
  }
  void set_hold_all(bool hold) { hold_all_ = hold; }
  void ReleaseOneHeld() {
    if (!held_.empty()) held_.erase(held_.begin());
  }
  void ReleaseAllHeld() {
    held_.clear();
    last_buffer_ = nullptr;
  }
  uint64_t frames() const { return frames_.load(); }
  const webrtc::scoped_refptr<webrtc::VideoFrameBuffer>& last_buffer() const {
    return last_buffer_;
  }

 private:
  bool hold_all_ = false;
  std::vector<webrtc::scoped_refptr<webrtc::VideoFrameBuffer>> held_;
  webrtc::scoped_refptr<webrtc::VideoFrameBuffer> last_buffer_;
  std::atomic<uint64_t> frames_{0};
};

class StubMultithread final : public ID3D11Multithread {
 public:
  explicit StubMultithread(BOOL protected_value)
      : protected_value_(protected_value) {}
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11Multithread)) {
      *ppv = static_cast<ID3D11Multithread*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE Enter() override {}
  void STDMETHODCALLTYPE Leave() override {}
  BOOL STDMETHODCALLTYPE SetMultithreadProtected(BOOL) override {
    return protected_value_;
  }
  BOOL STDMETHODCALLTYPE GetMultithreadProtected() override {
    return protected_value_;
  }

 private:
  std::atomic<ULONG> refs_{1};
  BOOL protected_value_;
};

class DelegatingDeviceContextWrapper final : public ID3D11DeviceContext {
 public:
  enum class MultithreadBehavior { kNoInterface, kAlwaysFalse };
  DelegatingDeviceContextWrapper(ID3D11DeviceContext* inner,
                                 MultithreadBehavior behavior)
      : inner_(inner), behavior_(behavior) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(ID3D11Multithread)) {
      if (behavior_ == MultithreadBehavior::kNoInterface) {
        *ppv = nullptr;
        return E_NOINTERFACE;
      }
      *ppv = new StubMultithread(FALSE);
      return S_OK;
    }
    if (riid == IID_IUnknown || riid == __uuidof(ID3D11DeviceContext) ||
        riid == __uuidof(ID3D11DeviceChild)) {
      *ppv = static_cast<ID3D11DeviceContext*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  void STDMETHODCALLTYPE GetDevice(ID3D11Device** p) override {
    inner_->GetDevice(p);
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID g, UINT* s, void* d) override {
    return inner_->GetPrivateData(g, s, d);
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID g, UINT s, const void* d) override {
    return inner_->SetPrivateData(g, s, d);
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID g, const IUnknown* d) override {
    return inner_->SetPrivateDataInterface(g, d);
  }
  void STDMETHODCALLTYPE VSSetConstantBuffers(UINT a, UINT b, ID3D11Buffer* const* c) override {
    inner_->VSSetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE PSSetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView* const* c) override {
    inner_->PSSetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE PSSetShader(ID3D11PixelShader* a, ID3D11ClassInstance* const* b, UINT c) override {
    inner_->PSSetShader(a, b, c);
  }
  void STDMETHODCALLTYPE PSSetSamplers(UINT a, UINT b, ID3D11SamplerState* const* c) override {
    inner_->PSSetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE VSSetShader(ID3D11VertexShader* a, ID3D11ClassInstance* const* b, UINT c) override {
    inner_->VSSetShader(a, b, c);
  }
  void STDMETHODCALLTYPE DrawIndexed(UINT a, UINT b, INT c) override {
    inner_->DrawIndexed(a, b, c);
  }
  void STDMETHODCALLTYPE Draw(UINT a, UINT b) override { inner_->Draw(a, b); }
  HRESULT STDMETHODCALLTYPE Map(ID3D11Resource* a, UINT b, D3D11_MAP c, UINT d, D3D11_MAPPED_SUBRESOURCE* e) override {
    return inner_->Map(a, b, c, d, e);
  }
  void STDMETHODCALLTYPE Unmap(ID3D11Resource* a, UINT b) override {
    inner_->Unmap(a, b);
  }
  void STDMETHODCALLTYPE PSSetConstantBuffers(UINT a, UINT b, ID3D11Buffer* const* c) override {
    inner_->PSSetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE IASetInputLayout(ID3D11InputLayout* a) override {
    inner_->IASetInputLayout(a);
  }
  void STDMETHODCALLTYPE IASetVertexBuffers(UINT a, UINT b, ID3D11Buffer* const* c, const UINT* d, const UINT* e) override {
    inner_->IASetVertexBuffers(a, b, c, d, e);
  }
  void STDMETHODCALLTYPE IASetIndexBuffer(ID3D11Buffer* a, DXGI_FORMAT b, UINT c) override {
    inner_->IASetIndexBuffer(a, b, c);
  }
  void STDMETHODCALLTYPE DrawIndexedInstanced(UINT a, UINT b, UINT c, INT d, UINT e) override {
    inner_->DrawIndexedInstanced(a, b, c, d, e);
  }
  void STDMETHODCALLTYPE DrawInstanced(UINT a, UINT b, UINT c, UINT d) override {
    inner_->DrawInstanced(a, b, c, d);
  }
  void STDMETHODCALLTYPE GSSetConstantBuffers(UINT a, UINT b, ID3D11Buffer* const* c) override {
    inner_->GSSetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE GSSetShader(ID3D11GeometryShader* a, ID3D11ClassInstance* const* b, UINT c) override {
    inner_->GSSetShader(a, b, c);
  }
  void STDMETHODCALLTYPE IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY a) override {
    inner_->IASetPrimitiveTopology(a);
  }
  void STDMETHODCALLTYPE VSSetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView* const* c) override {
    inner_->VSSetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE VSSetSamplers(UINT a, UINT b, ID3D11SamplerState* const* c) override {
    inner_->VSSetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE Begin(ID3D11Asynchronous* a) override { inner_->Begin(a); }
  void STDMETHODCALLTYPE End(ID3D11Asynchronous* a) override { inner_->End(a); }
  HRESULT STDMETHODCALLTYPE GetData(ID3D11Asynchronous* a, void* b, UINT c, UINT d) override {
    return inner_->GetData(a, b, c, d);
  }
  void STDMETHODCALLTYPE SetPredication(ID3D11Predicate* a, BOOL b) override {
    inner_->SetPredication(a, b);
  }
  void STDMETHODCALLTYPE GSSetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView* const* c) override {
    inner_->GSSetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE GSSetSamplers(UINT a, UINT b, ID3D11SamplerState* const* c) override {
    inner_->GSSetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE OMSetRenderTargets(UINT a, ID3D11RenderTargetView* const* b, ID3D11DepthStencilView* c) override {
    inner_->OMSetRenderTargets(a, b, c);
  }
  void STDMETHODCALLTYPE OMSetRenderTargetsAndUnorderedAccessViews(UINT a, ID3D11RenderTargetView* const* b, ID3D11DepthStencilView* c, UINT d, UINT e, ID3D11UnorderedAccessView* const* f, const UINT* g) override {
    inner_->OMSetRenderTargetsAndUnorderedAccessViews(a, b, c, d, e, f, g);
  }
  void STDMETHODCALLTYPE OMSetBlendState(ID3D11BlendState* a, const FLOAT b[4], UINT c) override {
    inner_->OMSetBlendState(a, b, c);
  }
  void STDMETHODCALLTYPE OMSetDepthStencilState(ID3D11DepthStencilState* a, UINT b) override {
    inner_->OMSetDepthStencilState(a, b);
  }
  void STDMETHODCALLTYPE SOSetTargets(UINT a, ID3D11Buffer* const* b, const UINT* c) override {
    inner_->SOSetTargets(a, b, c);
  }
  void STDMETHODCALLTYPE DrawAuto() override { inner_->DrawAuto(); }
  void STDMETHODCALLTYPE DrawIndexedInstancedIndirect(ID3D11Buffer* a, UINT b) override {
    inner_->DrawIndexedInstancedIndirect(a, b);
  }
  void STDMETHODCALLTYPE DrawInstancedIndirect(ID3D11Buffer* a, UINT b) override {
    inner_->DrawInstancedIndirect(a, b);
  }
  void STDMETHODCALLTYPE Dispatch(UINT a, UINT b, UINT c) override {
    inner_->Dispatch(a, b, c);
  }
  void STDMETHODCALLTYPE DispatchIndirect(ID3D11Buffer* a, UINT b) override {
    inner_->DispatchIndirect(a, b);
  }
  void STDMETHODCALLTYPE RSSetState(ID3D11RasterizerState* a) override {
    inner_->RSSetState(a);
  }
  void STDMETHODCALLTYPE RSSetViewports(UINT a, const D3D11_VIEWPORT* b) override {
    inner_->RSSetViewports(a, b);
  }
  void STDMETHODCALLTYPE RSSetScissorRects(UINT a, const D3D11_RECT* b) override {
    inner_->RSSetScissorRects(a, b);
  }
  void STDMETHODCALLTYPE CopySubresourceRegion(ID3D11Resource* a, UINT b, UINT c, UINT d, UINT e, ID3D11Resource* f, UINT g, const D3D11_BOX* h) override {
    inner_->CopySubresourceRegion(a, b, c, d, e, f, g, h);
  }
  void STDMETHODCALLTYPE CopyResource(ID3D11Resource* a, ID3D11Resource* b) override {
    inner_->CopyResource(a, b);
  }
  void STDMETHODCALLTYPE UpdateSubresource(ID3D11Resource* a, UINT b, const D3D11_BOX* c, const void* d, UINT e, UINT f) override {
    inner_->UpdateSubresource(a, b, c, d, e, f);
  }
  void STDMETHODCALLTYPE CopyStructureCount(ID3D11Buffer* a, UINT b, ID3D11UnorderedAccessView* c) override {
    inner_->CopyStructureCount(a, b, c);
  }
  void STDMETHODCALLTYPE ClearRenderTargetView(ID3D11RenderTargetView* a, const FLOAT b[4]) override {
    inner_->ClearRenderTargetView(a, b);
  }
  void STDMETHODCALLTYPE ClearUnorderedAccessViewUint(ID3D11UnorderedAccessView* a, const UINT b[4]) override {
    inner_->ClearUnorderedAccessViewUint(a, b);
  }
  void STDMETHODCALLTYPE ClearUnorderedAccessViewFloat(ID3D11UnorderedAccessView* a, const FLOAT b[4]) override {
    inner_->ClearUnorderedAccessViewFloat(a, b);
  }
  void STDMETHODCALLTYPE ClearDepthStencilView(ID3D11DepthStencilView* a, UINT b, FLOAT c, UINT8 d) override {
    inner_->ClearDepthStencilView(a, b, c, d);
  }
  void STDMETHODCALLTYPE GenerateMips(ID3D11ShaderResourceView* a) override {
    inner_->GenerateMips(a);
  }
  void STDMETHODCALLTYPE SetResourceMinLOD(ID3D11Resource* a, FLOAT b) override {
    inner_->SetResourceMinLOD(a, b);
  }
  FLOAT STDMETHODCALLTYPE GetResourceMinLOD(ID3D11Resource* a) override {
    return inner_->GetResourceMinLOD(a);
  }
  void STDMETHODCALLTYPE ResolveSubresource(ID3D11Resource* a, UINT b, ID3D11Resource* c, UINT d, DXGI_FORMAT e) override {
    inner_->ResolveSubresource(a, b, c, d, e);
  }
  void STDMETHODCALLTYPE ExecuteCommandList(ID3D11CommandList* a, BOOL b) override {
    inner_->ExecuteCommandList(a, b);
  }
  void STDMETHODCALLTYPE HSSetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView* const* c) override {
    inner_->HSSetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE HSSetShader(ID3D11HullShader* a, ID3D11ClassInstance* const* b, UINT c) override {
    inner_->HSSetShader(a, b, c);
  }
  void STDMETHODCALLTYPE HSSetSamplers(UINT a, UINT b, ID3D11SamplerState* const* c) override {
    inner_->HSSetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE HSSetConstantBuffers(UINT a, UINT b, ID3D11Buffer* const* c) override {
    inner_->HSSetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE DSSetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView* const* c) override {
    inner_->DSSetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE DSSetShader(ID3D11DomainShader* a, ID3D11ClassInstance* const* b, UINT c) override {
    inner_->DSSetShader(a, b, c);
  }
  void STDMETHODCALLTYPE DSSetSamplers(UINT a, UINT b, ID3D11SamplerState* const* c) override {
    inner_->DSSetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE DSSetConstantBuffers(UINT a, UINT b, ID3D11Buffer* const* c) override {
    inner_->DSSetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE CSSetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView* const* c) override {
    inner_->CSSetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE CSSetUnorderedAccessViews(UINT a, UINT b, ID3D11UnorderedAccessView* const* c, const UINT* d) override {
    inner_->CSSetUnorderedAccessViews(a, b, c, d);
  }
  void STDMETHODCALLTYPE CSSetShader(ID3D11ComputeShader* a, ID3D11ClassInstance* const* b, UINT c) override {
    inner_->CSSetShader(a, b, c);
  }
  void STDMETHODCALLTYPE CSSetSamplers(UINT a, UINT b, ID3D11SamplerState* const* c) override {
    inner_->CSSetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE CSSetConstantBuffers(UINT a, UINT b, ID3D11Buffer* const* c) override {
    inner_->CSSetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE VSGetConstantBuffers(UINT a, UINT b, ID3D11Buffer** c) override {
    inner_->VSGetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE PSGetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView** c) override {
    inner_->PSGetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE PSGetShader(ID3D11PixelShader** a, ID3D11ClassInstance** b, UINT* c) override {
    inner_->PSGetShader(a, b, c);
  }
  void STDMETHODCALLTYPE PSGetSamplers(UINT a, UINT b, ID3D11SamplerState** c) override {
    inner_->PSGetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE VSGetShader(ID3D11VertexShader** a, ID3D11ClassInstance** b, UINT* c) override {
    inner_->VSGetShader(a, b, c);
  }
  void STDMETHODCALLTYPE PSGetConstantBuffers(UINT a, UINT b, ID3D11Buffer** c) override {
    inner_->PSGetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE IAGetInputLayout(ID3D11InputLayout** a) override {
    inner_->IAGetInputLayout(a);
  }
  void STDMETHODCALLTYPE IAGetVertexBuffers(UINT a, UINT b, ID3D11Buffer** c, UINT* d, UINT* e) override {
    inner_->IAGetVertexBuffers(a, b, c, d, e);
  }
  void STDMETHODCALLTYPE IAGetIndexBuffer(ID3D11Buffer** a, DXGI_FORMAT* b, UINT* c) override {
    inner_->IAGetIndexBuffer(a, b, c);
  }
  void STDMETHODCALLTYPE GSGetConstantBuffers(UINT a, UINT b, ID3D11Buffer** c) override {
    inner_->GSGetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE GSGetShader(ID3D11GeometryShader** a, ID3D11ClassInstance** b, UINT* c) override {
    inner_->GSGetShader(a, b, c);
  }
  void STDMETHODCALLTYPE IAGetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY* a) override {
    inner_->IAGetPrimitiveTopology(a);
  }
  void STDMETHODCALLTYPE VSGetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView** c) override {
    inner_->VSGetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE VSGetSamplers(UINT a, UINT b, ID3D11SamplerState** c) override {
    inner_->VSGetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE GetPredication(ID3D11Predicate** a, BOOL* b) override {
    inner_->GetPredication(a, b);
  }
  void STDMETHODCALLTYPE GSGetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView** c) override {
    inner_->GSGetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE GSGetSamplers(UINT a, UINT b, ID3D11SamplerState** c) override {
    inner_->GSGetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE OMGetRenderTargets(UINT a, ID3D11RenderTargetView** b, ID3D11DepthStencilView** c) override {
    inner_->OMGetRenderTargets(a, b, c);
  }
  void STDMETHODCALLTYPE OMGetRenderTargetsAndUnorderedAccessViews(UINT a, ID3D11RenderTargetView** b, ID3D11DepthStencilView** c, UINT d, UINT e, ID3D11UnorderedAccessView** f) override {
    inner_->OMGetRenderTargetsAndUnorderedAccessViews(a, b, c, d, e, f);
  }
  void STDMETHODCALLTYPE OMGetBlendState(ID3D11BlendState** a, FLOAT b[4], UINT* c) override {
    inner_->OMGetBlendState(a, b, c);
  }
  void STDMETHODCALLTYPE OMGetDepthStencilState(ID3D11DepthStencilState** a, UINT* b) override {
    inner_->OMGetDepthStencilState(a, b);
  }
  void STDMETHODCALLTYPE SOGetTargets(UINT a, ID3D11Buffer** b) override {
    inner_->SOGetTargets(a, b);
  }
  void STDMETHODCALLTYPE RSGetState(ID3D11RasterizerState** a) override {
    inner_->RSGetState(a);
  }
  void STDMETHODCALLTYPE RSGetViewports(UINT* a, D3D11_VIEWPORT* b) override {
    inner_->RSGetViewports(a, b);
  }
  void STDMETHODCALLTYPE RSGetScissorRects(UINT* a, D3D11_RECT* b) override {
    inner_->RSGetScissorRects(a, b);
  }
  void STDMETHODCALLTYPE HSGetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView** c) override {
    inner_->HSGetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE HSGetShader(ID3D11HullShader** a, ID3D11ClassInstance** b, UINT* c) override {
    inner_->HSGetShader(a, b, c);
  }
  void STDMETHODCALLTYPE HSGetSamplers(UINT a, UINT b, ID3D11SamplerState** c) override {
    inner_->HSGetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE HSGetConstantBuffers(UINT a, UINT b, ID3D11Buffer** c) override {
    inner_->HSGetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE DSGetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView** c) override {
    inner_->DSGetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE DSGetShader(ID3D11DomainShader** a, ID3D11ClassInstance** b, UINT* c) override {
    inner_->DSGetShader(a, b, c);
  }
  void STDMETHODCALLTYPE DSGetSamplers(UINT a, UINT b, ID3D11SamplerState** c) override {
    inner_->DSGetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE DSGetConstantBuffers(UINT a, UINT b, ID3D11Buffer** c) override {
    inner_->DSGetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE CSGetShaderResources(UINT a, UINT b, ID3D11ShaderResourceView** c) override {
    inner_->CSGetShaderResources(a, b, c);
  }
  void STDMETHODCALLTYPE CSGetUnorderedAccessViews(UINT a, UINT b, ID3D11UnorderedAccessView** c) override {
    inner_->CSGetUnorderedAccessViews(a, b, c);
  }
  void STDMETHODCALLTYPE CSGetShader(ID3D11ComputeShader** a, ID3D11ClassInstance** b, UINT* c) override {
    inner_->CSGetShader(a, b, c);
  }
  void STDMETHODCALLTYPE CSGetSamplers(UINT a, UINT b, ID3D11SamplerState** c) override {
    inner_->CSGetSamplers(a, b, c);
  }
  void STDMETHODCALLTYPE CSGetConstantBuffers(UINT a, UINT b, ID3D11Buffer** c) override {
    inner_->CSGetConstantBuffers(a, b, c);
  }
  void STDMETHODCALLTYPE ClearState() override { inner_->ClearState(); }
  void STDMETHODCALLTYPE Flush() override { inner_->Flush(); }
  D3D11_DEVICE_CONTEXT_TYPE STDMETHODCALLTYPE GetType() override {
    return inner_->GetType();
  }
  UINT STDMETHODCALLTYPE GetContextFlags() override {
    return inner_->GetContextFlags();
  }
  HRESULT STDMETHODCALLTYPE FinishCommandList(BOOL a, ID3D11CommandList** b) override {
    return inner_->FinishCommandList(a, b);
  }

 private:
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> inner_;
  MultithreadBehavior behavior_;
  std::atomic<ULONG> refs_{1};
};

class TrackingDxgiResource final : public IDXGIResource {
 public:
  TrackingDxgiResource(Microsoft::WRL::ComPtr<ID3D11Texture2D> texture,
                       std::vector<std::string>* events)
      : texture_(std::move(texture)), events_(events) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(IDXGIObject) ||
        riid == __uuidof(IDXGIDeviceSubObject) ||
        riid == __uuidof(IDXGIResource)) {
      *ppv = static_cast<IDXGIResource*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(ID3D11Texture2D)) {
      return texture_.CopyTo(reinterpret_cast<ID3D11Texture2D**>(ppv));
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) {
      if (events_) events_->push_back("resource_zero_refs");
      delete this;
    }
    return n;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetParent(REFIID, void**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetDevice(REFIID, void**) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetSharedHandle(HANDLE*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetUsage(DXGI_USAGE*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetEvictionPriority(UINT) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetEvictionPriority(UINT*) override {
    return E_NOTIMPL;
  }

 private:
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture_;
  std::vector<std::string>* events_;
  std::atomic<ULONG> refs_{1};
};

class MockOutputDuplication final : public IDXGIOutputDuplication {
 public:
  MockOutputDuplication(Microsoft::WRL::ComPtr<ID3D11Texture2D> frame_texture,
                        std::vector<std::string>* events)
      : frame_texture_(std::move(frame_texture)), events_(events) {}

  void set_frame_texture(Microsoft::WRL::ComPtr<ID3D11Texture2D> tex) {
    frame_texture_ = std::move(tex);
  }
  void EnqueueFrame(Microsoft::WRL::ComPtr<ID3D11Texture2D> tex) {
    scripted_results_.push_back({S_OK, std::move(tex)});
  }
  void EnqueueResult(HRESULT hr) {
    scripted_results_.push_back({hr, nullptr});
  }
  void set_default_acquire_hr(HRESULT hr) { default_acquire_hr_ = hr; }
  int acquire_calls() const { return acquire_calls_; }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(IDXGIObject) ||
        riid == __uuidof(IDXGIOutputDuplication)) {
      *ppv = static_cast<IDXGIOutputDuplication*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateData(REFGUID, UINT, const void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE SetPrivateDataInterface(REFGUID, const IUnknown*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetPrivateData(REFGUID, UINT*, void*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE GetParent(REFIID, void**) override {
    return E_NOTIMPL;
  }
  void STDMETHODCALLTYPE GetDesc(DXGI_OUTDUPL_DESC*) override {}
  HRESULT STDMETHODCALLTYPE AcquireNextFrame(
      UINT,
      DXGI_OUTDUPL_FRAME_INFO* info,
      IDXGIResource** resource) override {
    if (!info || !resource) return E_POINTER;
    ++acquire_calls_;
    *info = {};
    *resource = nullptr;
    HRESULT hr = default_acquire_hr_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> tex = frame_texture_;
    if (!scripted_results_.empty()) {
      hr = scripted_results_.front().hr;
      tex = scripted_results_.front().texture;
      scripted_results_.pop_front();
    }
    if (FAILED(hr)) return hr;
    info->LastPresentTime.QuadPart = ++present_counter_;
    auto* tracking = new TrackingDxgiResource(tex, events_);
    *resource = tracking;
    if (events_) events_->push_back("acquire_frame");
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetFrameDirtyRects(UINT, RECT*, UINT* req) override {
    if (req) *req = 0;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetFrameMoveRects(UINT, DXGI_OUTDUPL_MOVE_RECT*, UINT* req) override {
    if (req) *req = 0;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetFramePointerShape(UINT, void*, UINT* req, DXGI_OUTDUPL_POINTER_SHAPE_INFO*) override {
    if (req) *req = 0;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE MapDesktopSurface(DXGI_MAPPED_RECT*) override {
    return E_NOTIMPL;
  }
  HRESULT STDMETHODCALLTYPE UnMapDesktopSurface() override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE ReleaseFrame() override {
    if (events_) events_->push_back("release_frame");
    return S_OK;
  }

 private:
  Microsoft::WRL::ComPtr<ID3D11Texture2D> frame_texture_;
  struct ScriptedAcquire {
    HRESULT hr = S_OK;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  };
  std::deque<ScriptedAcquire> scripted_results_;
  HRESULT default_acquire_hr_ = S_OK;
  int acquire_calls_ = 0;
  std::vector<std::string>* events_;
  LONGLONG present_counter_ = 0;
  std::atomic<ULONG> refs_{1};
};

class MetadataOnlyFrameSink final
    : public webrtc::VideoSinkInterface<webrtc::VideoFrame> {
 public:
  void OnFrame(const webrtc::VideoFrame& frame) override {
    width_ = frame.width();
    height_ = frame.height();
    last_buffer_type_ = static_cast<int>(frame.video_frame_buffer()->type());
    last_storage_ = frame.video_frame_buffer()->storage_representation();
    frames_++;
  }

  uint64_t frames() const { return frames_.load(); }
  int width() const { return width_.load(); }
  int height() const { return height_.load(); }
  int last_buffer_type() const { return last_buffer_type_.load(); }
  std::string last_storage() const { return last_storage_; }

 private:
  std::atomic<uint64_t> frames_{0};
  std::atomic<int> width_{0};
  std::atomic<int> height_{0};
  std::atomic<int> last_buffer_type_{-1};
  std::string last_storage_;
};

bool CreateTestD3D11Device(Microsoft::WRL::ComPtr<ID3D11Device>* out_device,
                           Microsoft::WRL::ComPtr<ID3D11DeviceContext>* out_ctx) {
  const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1,
                                      D3D_FEATURE_LEVEL_11_0,
                                      D3D_FEATURE_LEVEL_10_1,
                                      D3D_FEATURE_LEVEL_10_0};
  D3D_FEATURE_LEVEL selected{};
  UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
  for (D3D_DRIVER_TYPE type :
       {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP}) {
    if (SUCCEEDED(D3D11CreateDevice(nullptr, type, nullptr, flags, levels,
                                    ARRAYSIZE(levels), D3D11_SDK_VERSION,
                                    out_device->ReleaseAndGetAddressOf(),
                                    &selected,
                                    out_ctx->ReleaseAndGetAddressOf()))) {
      EXPECT_TRUE(
          DxgiDesktopSource::EnableMultithreadProtectionForContext(out_ctx->Get()));
      return true;
    }
  }
  return false;
}

Microsoft::WRL::ComPtr<ID3D11Texture2D> CreateSolidTestBgraTexture(
    ID3D11Device* device,
    UINT width,
    UINT height,
    uint8_t b,
    uint8_t g,
    uint8_t r) {
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.MipLevels = 1;
  desc.ArraySize = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
  std::vector<uint8_t> pixels(static_cast<size_t>(width) * height * 4);
  for (size_t i = 0; i < pixels.size(); i += 4) {
    pixels[i] = b;
    pixels[i + 1] = g;
    pixels[i + 2] = r;
    pixels[i + 3] = 255;
  }
  D3D11_SUBRESOURCE_DATA init{};
  init.pSysMem = pixels.data();
  init.SysMemPitch = width * 4;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  if (FAILED(device->CreateTexture2D(&desc, &init, &texture))) return nullptr;
  return texture;
}

std::string UserObjectName(HANDLE object) {
  wchar_t value[256] = {};
  DWORD required = 0;
  if (!object || !GetUserObjectInformationW(object, UOI_NAME, value,
                                             sizeof(value), &required)) {
    return "unavailable";
  }
  std::string result;
  for (const wchar_t character : value) {
    if (character == L'\0') break;
    result.push_back(character <= 0x7f ? static_cast<char>(character) : '?');
  }
  return result.empty() ? "unavailable" : result;
}

class BoundedDesktopStimulus final {
 public:
  explicit BoundedDesktopStimulus(const RECT& bounds)
      : origin_x_(bounds.left + 8), origin_y_(bounds.top + 8) {
    window_ = CreateWindowExW(
        WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE, L"STATIC", L"",
        WS_POPUP | WS_VISIBLE, origin_x_, origin_y_, 48, 48, nullptr, nullptr,
        GetModuleHandleW(nullptr), nullptr);
    if (window_) {
      ShowWindow(window_, SW_SHOWNOACTIVATE);
      UpdateWindow(window_);
    }
  }

  ~BoundedDesktopStimulus() {
    if (window_) DestroyWindow(window_);
  }

  bool created() const { return window_ != nullptr; }

  void Move(int offset) {
    if (!window_) return;
    SetWindowPos(window_, HWND_TOPMOST, origin_x_ + offset, origin_y_, 48, 48,
                 SWP_NOACTIVATE | SWP_SHOWWINDOW);
    RedrawWindow(window_, nullptr, nullptr,
                 RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN);
    GdiFlush();
  }

 private:
  HWND window_ = nullptr;
  int origin_x_ = 0;
  int origin_y_ = 0;
};

TEST(DisplayCaptureTest, PrefersLiveNativeCursorOverCachedDxgiPosition) {
  EXPECT_EQ(SelectCursorSnapshotSource(true, true),
            CursorSnapshotSource::kNative);
  EXPECT_EQ(SelectCursorSnapshotSource(true, false),
            CursorSnapshotSource::kNative);
  EXPECT_EQ(SelectCursorSnapshotSource(false, true),
            CursorSnapshotSource::kDxgi);
  EXPECT_EQ(SelectCursorSnapshotSource(false, false),
            CursorSnapshotSource::kNone);
}

TEST(DisplayCaptureTest, RequestsFrameWhenLiveCursorStateChanges) {
  CursorSnapshot unavailable;
  CursorSnapshot previous;
  previous.available = true;
  previous.position = POINT{10, 20};
  previous.handle = reinterpret_cast<HCURSOR>(1);
  previous.flags = CURSOR_SHOWING;

  EXPECT_FALSE(CursorSnapshotChanged(unavailable, unavailable));
  EXPECT_TRUE(CursorSnapshotChanged(unavailable, previous));
  EXPECT_TRUE(CursorSnapshotChanged(previous, unavailable));
  EXPECT_FALSE(CursorSnapshotChanged(previous, previous));
  CursorSnapshot moved = previous;
  moved.position.x = 11;
  EXPECT_TRUE(CursorSnapshotChanged(previous, moved));
  CursorSnapshot shape_changed = previous;
  shape_changed.handle = reinterpret_cast<HCURSOR>(2);
  EXPECT_TRUE(CursorSnapshotChanged(previous, shape_changed));
  CursorSnapshot hidden = previous;
  hidden.flags = 0;
  EXPECT_TRUE(CursorSnapshotChanged(previous, hidden));
}

TEST(DisplayCaptureTest, ReportsSanitizedInteractiveTopology) {
  if (!InventoryEnabled()) {
    GTEST_SKIP() << "set IMCODES_RUN_DISPLAY_INVENTORY=1 in the active session";
  }
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const std::vector<DisplayInfo> displays = EnumerateDisplays();
  RecordProperty("display_count", static_cast<int>(displays.size()));
  RecordProperty("topology_state",
                 displays.empty() ? "unavailable" : "available");
  for (size_t index = 0; index < displays.size(); ++index) {
    const DisplayInfo& display = displays[index];
    std::ostringstream value;
    value << "bounds=" << display.desktop_rect.left << ','
          << display.desktop_rect.top << ',' << display.desktop_rect.right
          << ',' << display.desktop_rect.bottom << ";physical="
          << display.width << 'x' << display.height << ";rotation="
          << display.rotation_degrees << ";dpiScale=" << std::fixed
          << std::setprecision(2) << display.dpi_scale << ";primary="
          << (display.primary ? "true" : "false");
    RecordProperty("display_" + std::to_string(index), value.str());
  }
}

TEST(DisplayCaptureTest, ProducesFramesWithoutPersistingPixels) {
  if (!CaptureLivenessEnabled()) {
    GTEST_SKIP() << "set IMCODES_RUN_DISPLAY_CAPTURE_LIVENESS=1 in the active session";
  }
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  const std::vector<DisplayInfo> displays = EnumerateDisplays();
  ASSERT_FALSE(displays.empty());
  auto selected = displays.begin();
  if (RequireImcodesVirtualDisplay()) {
    selected = std::find_if(displays.begin(), displays.end(),
                            [](const DisplayInfo& display) {
                              return display.imcodes_virtual;
                            });
    ASSERT_NE(selected, displays.end());
  }
  RecordProperty("selected_imcodes_virtual", selected->imcodes_virtual);
  // Mirror the worker exactly: the GDI fallback is always permitted and only
  // engages once DXGI has produced no frame at all.
  auto source =
      DxgiDesktopSource::Create(*selected, CaptureFallback::kDesktopGdi);
  ASSERT_TRUE(source);
  MetadataOnlyFrameSink sink;
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());
  source->Start();
  DWORD session_id = 0;
  ProcessIdToSessionId(GetCurrentProcessId(), &session_id);
  RecordProperty("process_session_id", static_cast<int>(session_id));
  RecordProperty("window_station", UserObjectName(GetProcessWindowStation()));
  RecordProperty("thread_desktop",
                 UserObjectName(GetThreadDesktop(GetCurrentThreadId())));
  RecordProperty("remote_session", GetSystemMetrics(SM_REMOTESESSION) != 0);

  // Desktop Duplication is change-driven and need not return an initial frame
  // on a perfectly static desktop. Create and move one small, non-activating
  // test-only window on this process's desktop. This is bounded and reversible,
  // and the test still never inspects or persists frame contents.
  std::this_thread::sleep_for(std::chrono::milliseconds(750));
  BoundedDesktopStimulus stimulus(selected->desktop_rect);
  RecordProperty("stimulus_created", stimulus.created());
  for (int offset = 0; offset < 48 && sink.frames() == 0; offset += 4) {
    stimulus.Move(offset);
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::seconds(10);
  while (sink.frames() == 0 && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  source->Stop();
  source->RemoveSink(&sink);
  RecordProperty("frames_observed", static_cast<int>(sink.frames()));
  RecordProperty("frame_width", sink.width());
  RecordProperty("frame_height", sink.height());
  RecordProperty("capture_failures",
                 static_cast<int>(source->dropped_frames()));
  RecordProperty("native_dxgi_frames",
                 static_cast<int>(source->native_dxgi_frames()));
  RecordProperty("gdi_attempts", static_cast<int>(source->gdi_attempts()));
  RecordProperty("gdi_last_error", static_cast<int>(source->gdi_last_error()));
  EXPECT_GT(sink.frames(), 0u);
  EXPECT_EQ(sink.width(), selected->width);
  EXPECT_EQ(sink.height(), selected->height);
}

TEST(DisplayCaptureTest, D3D11TexturePoolRecyclesSlotsAndRespectsGenerations) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }

  auto pool = std::make_shared<D3D11TexturePool>();
  std::vector<webrtc::scoped_refptr<D3D11TextureVideoFrameBuffer>> held;
  for (size_t i = 0; i < D3D11TexturePool::kMaxPoolSlots; ++i) {
    auto slot = pool->Acquire(device.Get(), 64, 32);
    ASSERT_TRUE(slot.texture);
    EXPECT_EQ(slot.slot_index, i);
    auto buf = D3D11TextureVideoFrameBuffer::Create(
        device, context, slot.texture, 64, 32, 0, pool, slot.slot_index,
        slot.generation);
    ASSERT_TRUE(buf);
    held.push_back(buf);
  }
  EXPECT_EQ(pool->PoolSize(), D3D11TexturePool::kMaxPoolSlots);
  EXPECT_EQ(pool->ActiveInUseCount(), D3D11TexturePool::kMaxPoolSlots);

  // Acquiring past kMaxPoolSlots must refuse unbounded allocation and return
  // empty without clobbering active slots or growing PoolSize().
  auto over_cap_slot = pool->Acquire(device.Get(), 64, 32);
  EXPECT_FALSE(over_cap_slot.texture);
  EXPECT_EQ(pool->PoolSize(), D3D11TexturePool::kMaxPoolSlots);
  EXPECT_EQ(pool->ActiveInUseCount(), D3D11TexturePool::kMaxPoolSlots);

  // Releasing slot 0 makes it reusable without growing the pool.
  held[0] = nullptr;
  EXPECT_EQ(pool->ActiveInUseCount(), D3D11TexturePool::kMaxPoolSlots - 1);
  auto reused = pool->Acquire(device.Get(), 64, 32);
  ASSERT_TRUE(reused.texture);
  EXPECT_EQ(reused.slot_index, 0u);
  EXPECT_EQ(pool->PoolSize(), D3D11TexturePool::kMaxPoolSlots);
  held[0] = D3D11TextureVideoFrameBuffer::Create(
      device, context, reused.texture, 64, 32, 0, pool, reused.slot_index,
      reused.generation);

  // Geometry change advances generation; dropping older-generation buffers must
  // not release the newer generation's slot.
  const uint64_t old_gen = pool->Generation();
  auto resized_slot = pool->Acquire(device.Get(), 128, 64);
  ASSERT_TRUE(resized_slot.texture);
  EXPECT_GT(pool->Generation(), old_gen);
  EXPECT_EQ(pool->ActiveInUseCount(), 1u);
  auto resized_buf = D3D11TextureVideoFrameBuffer::Create(
      device, context, resized_slot.texture, 128, 64, 0, pool,
      resized_slot.slot_index, resized_slot.generation);
  held.clear();
  EXPECT_EQ(pool->ActiveInUseCount(), 1u);
  resized_buf = nullptr;
  EXPECT_EQ(pool->ActiveInUseCount(), 0u);
}

TEST(DisplayCaptureTest,
     VerifyMultithreadProtectionAndUnprotectedContextFallback) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }

  // Production helper confirms immediate context protection is enabled.
  Microsoft::WRL::ComPtr<ID3D11Multithread> mt;
  ASSERT_TRUE(SUCCEEDED(context.As(&mt)) && mt);
  EXPECT_TRUE(mt->GetMultithreadProtected());
  EXPECT_TRUE(DxgiDesktopSource::EnableMultithreadProtectionForContext(
      context.Get()));

  // Immediate context failing QueryInterface(ID3D11Multithread) or refusing
  // GetMultithreadProtected() must return false from the production helper.
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> no_mt;
  no_mt.Attach(new DelegatingDeviceContextWrapper(
      context.Get(),
      DelegatingDeviceContextWrapper::MultithreadBehavior::kNoInterface));
  EXPECT_FALSE(
      DxgiDesktopSource::EnableMultithreadProtectionForContext(no_mt.Get()));

  Microsoft::WRL::ComPtr<ID3D11DeviceContext> false_mt;
  false_mt.Attach(new DelegatingDeviceContextWrapper(
      context.Get(),
      DelegatingDeviceContextWrapper::MultithreadBehavior::kAlwaysFalse));
  EXPECT_FALSE(DxgiDesktopSource::EnableMultithreadProtectionForContext(
      false_mt.Get()));

  // Capture path with an unprotected context must convert on the capture thread
  // to CPU I420 and never leak D3D11TextureVideoFrameBuffer off-thread.
  auto tex = CreateSolidTestBgraTexture(device.Get(), 64, 32, 30, 180, 90);
  ASSERT_TRUE(tex);
  std::vector<std::string> events;
  Microsoft::WRL::ComPtr<IDXGIOutputDuplication> dup;
  dup.Attach(new MockOutputDuplication(tex, &events));
  DisplayInfo display;
  display.id = "unprotected_ctx_display";
  display.width = 64;
  display.height = 32;
  auto source = DxgiDesktopSource::Create(display, CaptureFallback::kNone);
  HoldingFrameSink sink;
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());
  source->SetDuplicationStateForTest(device, no_mt, dup);
  EXPECT_FALSE(source->duplication_multithread_protected());
  ASSERT_TRUE(source->CaptureOneForTest());
  EXPECT_EQ(source->native_dxgi_frames(), 0u);
  ASSERT_EQ(sink.frames(), 1u);
  ASSERT_TRUE(sink.last_buffer());
  EXPECT_EQ(sink.last_buffer()->type(), webrtc::VideoFrameBuffer::Type::kI420);
  source->RemoveSink(&sink);
}

TEST(DisplayCaptureTest,
     CaptureOneBoundsPoolSaturationWithoutResetAndRecovers) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }
  // Distinct colors: bright green for frames 1..6, then bright blue as the
  // final desktop update before DXGI goes static (DXGI_ERROR_WAIT_TIMEOUT).
  auto green_tex = CreateSolidTestBgraTexture(device.Get(), 64, 32, 20, 240, 20);
  auto final_blue_tex =
      CreateSolidTestBgraTexture(device.Get(), 64, 32, 240, 20, 20);
  ASSERT_TRUE(green_tex);
  ASSERT_TRUE(final_blue_tex);
  std::vector<std::string> events;
  Microsoft::WRL::ComPtr<MockOutputDuplication> mock_dup;
  mock_dup.Attach(new MockOutputDuplication(green_tex, &events));
  for (size_t i = 0; i < D3D11TexturePool::kMaxPoolSlots; ++i) {
    mock_dup->EnqueueFrame(green_tex);
  }
  mock_dup->EnqueueFrame(final_blue_tex);
  mock_dup->set_default_acquire_hr(DXGI_ERROR_WAIT_TIMEOUT);

  DisplayInfo display;
  display.id = "pool_cap_display";
  display.width = 64;
  display.height = 32;
  auto source = DxgiDesktopSource::Create(display, CaptureFallback::kNone);
  HoldingFrameSink sink;
  sink.set_hold_all(true);
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());
  source->SetDuplicationStateForTest(device, context, mock_dup);

  for (size_t i = 0; i < D3D11TexturePool::kMaxPoolSlots; ++i) {
    ASSERT_TRUE(source->CaptureOneForTest());
  }
  EXPECT_EQ(mock_dup->acquire_calls(),
            static_cast<int>(D3D11TexturePool::kMaxPoolSlots));
  EXPECT_EQ(source->TexturePoolInUseCountForTest(),
            D3D11TexturePool::kMaxPoolSlots);

  // While saturated, CaptureOne must skip AcquireNextFrame so the pending
  // final_blue_tex desktop update is preserved unconsumed in DXGI.
  EXPECT_FALSE(source->CaptureOneForTest());
  EXPECT_TRUE(source->last_capture_saturated());
  EXPECT_EQ(mock_dup->acquire_calls(),
            static_cast<int>(D3D11TexturePool::kMaxPoolSlots));
  EXPECT_EQ(source->TexturePoolInUseCountForTest(),
            D3D11TexturePool::kMaxPoolSlots);

  // Releasing one downstream buffer restores headroom; the next capture pulls
  // the unconsumed final_blue_tex update and updates last_frame_.
  sink.ReleaseOneHeld();
  EXPECT_LT(source->TexturePoolInUseCountForTest(),
            D3D11TexturePool::kMaxPoolSlots);
  ASSERT_TRUE(source->CaptureOneForTest());
  EXPECT_FALSE(source->last_capture_saturated());
  EXPECT_EQ(mock_dup->acquire_calls(),
            static_cast<int>(D3D11TexturePool::kMaxPoolSlots) + 1);
  ASSERT_TRUE(sink.last_buffer());
  auto blue_i420 = sink.last_buffer()->ToI420();
  ASSERT_TRUE(blue_i420);
  // Blue BGRA (240,20,20) has high U (~210) vs green (20,240,20) low U (~50).
  EXPECT_GT(blue_i420->DataU()[0], 150);

  // Subsequent static desktop (DXGI_ERROR_WAIT_TIMEOUT) once pool has headroom
  // must replay the NEW final_blue_tex frame rather than any stale green frame.
  sink.ReleaseOneHeld();
  EXPECT_FALSE(source->CaptureOneForTest(CaptureWaitPolicy::kRequireFreshFrame));
  const uint64_t frames_before_replay = sink.frames();
  source->AgeLastBroadcastForTest();
  EXPECT_TRUE(source->CaptureOneForTest(CaptureWaitPolicy::kReuseLastFrame));
  EXPECT_EQ(sink.frames(), frames_before_replay + 1);
  ASSERT_TRUE(sink.last_buffer());
  auto replayed_i420 = sink.last_buffer()->ToI420();
  ASSERT_TRUE(replayed_i420);
  EXPECT_GT(replayed_i420->DataU()[0], 150);
  sink.ReleaseAllHeld();
  source->ReleaseLastFrameForTest();
  source->RemoveSink(&sink);
}

TEST(DisplayCaptureTest,
     CaptureOneReleasesDxgiResourceBeforeReleaseFrameOnSuccessAndEarlyExit) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }
  auto bgra_tex = CreateSolidTestBgraTexture(device.Get(), 64, 32, 10, 80, 190);
  ASSERT_TRUE(bgra_tex);
  std::vector<std::string> events;
  Microsoft::WRL::ComPtr<MockOutputDuplication> mock_dup;
  mock_dup.Attach(new MockOutputDuplication(bgra_tex, &events));
  DisplayInfo display;
  display.id = "release_order_display";
  display.width = 64;
  display.height = 32;
  auto source = DxgiDesktopSource::Create(display, CaptureFallback::kNone);
  source->SetDuplicationStateForTest(device, context, mock_dup);

  ASSERT_TRUE(source->CaptureOneForTest());
  ASSERT_EQ(events.size(), 3u);
  EXPECT_EQ(events[0], "acquire_frame");
  EXPECT_EQ(events[1], "resource_zero_refs");
  EXPECT_EQ(events[2], "release_frame");

  // Unsupported format causes an early return inside CaptureOne(); the raw
  // IDXGIResource must STILL hit zero references strictly before ReleaseFrame().
  D3D11_TEXTURE2D_DESC bad_desc{};
  bad_desc.Width = 64;
  bad_desc.Height = 32;
  bad_desc.MipLevels = 1;
  bad_desc.ArraySize = 1;
  bad_desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
  bad_desc.SampleDesc.Count = 1;
  bad_desc.Usage = D3D11_USAGE_DEFAULT;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> bad_tex;
  ASSERT_TRUE(SUCCEEDED(device->CreateTexture2D(&bad_desc, nullptr, &bad_tex)));
  events.clear();
  mock_dup->set_frame_texture(bad_tex);
  EXPECT_FALSE(source->CaptureOneForTest());
  ASSERT_EQ(events.size(), 3u);
  EXPECT_EQ(events[0], "acquire_frame");
  EXPECT_EQ(events[1], "resource_zero_refs");
  EXPECT_EQ(events[2], "release_frame");

  // DXGI_ERROR_WAIT_TIMEOUT must NOT call ReleaseFrame().
  events.clear();
  mock_dup->EnqueueResult(DXGI_ERROR_WAIT_TIMEOUT);
  EXPECT_FALSE(source->CaptureOneForTest(CaptureWaitPolicy::kRequireFreshFrame));
  EXPECT_TRUE(events.empty());

  // DXGI_ERROR_ACCESS_LOST must reset duplication without calling ReleaseFrame().
  events.clear();
  mock_dup->EnqueueResult(DXGI_ERROR_ACCESS_LOST);
  EXPECT_FALSE(source->CaptureOneForTest());
  EXPECT_TRUE(events.empty());
  const int calls_before = mock_dup->acquire_calls();
  EXPECT_FALSE(source->CaptureOneForTest());
  EXPECT_EQ(mock_dup->acquire_calls(), calls_before);

  source->ReleaseLastFrameForTest();
}

TEST(DisplayCaptureTest,
     D3D11TextureBufferPerformsLazyToI420WithRotationAndShieldEnforcement) {
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  if (!CreateTestD3D11Device(&device, &context)) {
    GTEST_SKIP() << "no D3D11 hardware or WARP adapter available";
  }

  auto pool = std::make_shared<D3D11TexturePool>();
  auto tex = CreateSolidTestBgraTexture(device.Get(), 64, 32, 40, 200, 120);
  ASSERT_TRUE(tex);

  // Non-rotated buffer: lazy ToI420() caches output and reads non-black pixels.
  auto slot = pool->Acquire(device.Get(), 64, 32);
  ASSERT_TRUE(slot.texture);
  context->CopyResource(slot.texture.Get(), tex.Get());
  auto buf = D3D11TextureVideoFrameBuffer::Create(
      device, context, slot.texture, 64, 32, 0, pool, slot.slot_index,
      slot.generation);
  ASSERT_TRUE(buf);
  EXPECT_EQ(buf->type(), webrtc::VideoFrameBuffer::Type::kNative);
  EXPECT_EQ(buf->storage_representation(), kD3D11TextureBufferStorageTag);
  EXPECT_EQ(buf->width(), 64);
  EXPECT_EQ(buf->height(), 32);

  auto i420_a = buf->ToI420();
  auto i420_b = buf->ToI420();
  ASSERT_TRUE(i420_a);
  EXPECT_EQ(i420_a.get(), i420_b.get());
  EXPECT_EQ(i420_a->width(), 64);
  EXPECT_EQ(i420_a->height(), 32);
  EXPECT_GT(i420_a->DataY()[0], 100);

  // 90-degree rotated buffer swaps logical width/height and rotates ToI420().
  auto rot_buf = D3D11TextureVideoFrameBuffer::Create(device, context, tex, 64,
                                                      32, 90);
  ASSERT_TRUE(rot_buf);
  EXPECT_EQ(rot_buf->width(), 32);
  EXPECT_EQ(rot_buf->height(), 64);
  EXPECT_EQ(rot_buf->texture_width(), 64);
  EXPECT_EQ(rot_buf->texture_height(), 32);
  auto rot_i420 = rot_buf->ToI420();
  ASSERT_TRUE(rot_i420);
  EXPECT_EQ(rot_i420->width(), 32);
  EXPECT_EQ(rot_i420->height(), 64);

  // Privacy shield single chokepoint: native GPU frames must NEVER pass
  // BroadcastFrame while EngagePrivacyShield() is active.
  DisplayInfo display;
  display.id = "test_display";
  display.width = 64;
  display.height = 32;
  auto source = DxgiDesktopSource::Create(display, CaptureFallback::kNone);
  ASSERT_TRUE(source);
  MetadataOnlyFrameSink sink;
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());

  source->EngagePrivacyShield();
  const uint64_t gen_before = source->shield_generation();
  source->BroadcastBufferForTest(buf);
  EXPECT_EQ(sink.frames(), 1u);
  EXPECT_EQ(sink.last_buffer_type(),
            static_cast<int>(webrtc::VideoFrameBuffer::Type::kI420));
  EXPECT_NE(sink.last_storage(), kD3D11TextureBufferStorageTag);
  EXPECT_GT(source->shield_generation(), gen_before);

  source->ReleasePrivacyShield();
  source->BroadcastBufferForTest(buf);
  EXPECT_EQ(sink.frames(), 2u);
  EXPECT_EQ(sink.last_buffer_type(),
            static_cast<int>(webrtc::VideoFrameBuffer::Type::kNative));
  EXPECT_EQ(sink.last_storage(), kD3D11TextureBufferStorageTag);

  // RequestImmediateFrame re-emits last_frame_ right away without waiting 2s,
  // never crosses privacy boundaries, and EngagePrivacyShield + static refresh
  // still emit synthetic shield frames with no DXGI pixel retention.
  EXPECT_FALSE(source->RequestImmediateFrame());
  source->StoreLastFrameForTest(buf);
  EXPECT_TRUE(source->RequestImmediateFrame());
  EXPECT_EQ(sink.frames(), 3u);
  EXPECT_EQ(sink.last_storage(), kD3D11TextureBufferStorageTag);

  source->EngagePrivacyShield();
  EXPECT_EQ(sink.frames(), 4u);
  EXPECT_NE(sink.last_storage(), kD3D11TextureBufferStorageTag);
  EXPECT_FALSE(source->RequestImmediateFrame());

  // Static desktop while shielded: ReuseLastFrameAfterWait must continue
  // broadcasting opaque shield frames with no new DXGI capture.
  source->AgeLastBroadcastForTest();
  EXPECT_TRUE(source->ReuseLastFrameAfterWaitForTest());
  EXPECT_EQ(sink.frames(), 5u);
  EXPECT_NE(sink.last_storage(), kD3D11TextureBufferStorageTag);

  source->StoreLastFrameForTest(buf);
  EXPECT_FALSE(source->RequestImmediateFrame());
  source->ReleasePrivacyShield();
  EXPECT_FALSE(source->RequestImmediateFrame());
  source->StoreLastFrameForTest(buf);
  EXPECT_TRUE(source->RequestImmediateFrame());
  EXPECT_EQ(sink.frames(), 6u);
  EXPECT_EQ(sink.last_storage(), kD3D11TextureBufferStorageTag);

  source->RemoveSink(&sink);
}

TEST(DxgiDesktopSourceTest, ExternalDisplayKeyAndPrivacyShieldEnforcedAtBroadcast) {
  DisplayInfo display;
  display.id = "ext_panel_1";
  display.label = "External Panel";
  display.width = 640;
  display.height = 480;
  display.desktop_rect = {0, 0, 640, 480};
  display.available = true;
  display.external_source = true;
  display.external_source_id = "panel_1";
  display.external_pid = static_cast<uint32_t>(GetCurrentProcessId());
  display.external_use_keyed_mutex = true;
  const std::string base_key = DisplaySourceKey(display);
  EXPECT_EQ(base_key,
            "ext:panel_1:" + std::to_string(display.external_pid) +
                ":640x480:1");

  DisplayInfo restarted = display;
  restarted.external_pid += 1;
  EXPECT_NE(DisplaySourceKey(restarted), base_key);

  DisplayInfo resized = display;
  resized.width = 1280;
  resized.height = 720;
  EXPECT_NE(DisplaySourceKey(resized), base_key);

  DisplayInfo no_mutex = display;
  no_mutex.external_use_keyed_mutex = false;
  EXPECT_NE(DisplaySourceKey(no_mutex), base_key);

  auto source = DxgiDesktopSource::Create(display);
  HoldingFrameSink sink;
  source->AddOrUpdateSink(&sink, webrtc::VideoSinkWants());
  auto real_frame = webrtc::I420Buffer::Create(64, 64);
  webrtc::I420Buffer::SetBlack(real_frame.get());

  source->EngagePrivacyShield();
  const uint64_t gen_before = source->shield_generation();
  source->BroadcastBufferForTest(real_frame);
  EXPECT_GT(source->shield_generation(), gen_before);
  EXPECT_NE(sink.last_buffer(), real_frame);
  source->ReleasePrivacyShield();
  source->RemoveSink(&sink);
}

TEST(DxgiDesktopSourceTest,
     ExternalInitialFrameControllerWaitsOnlyAfterFirstBroadcast) {
  ExternalInitialFrameController controller;
  EXPECT_FALSE(controller.needs_initial_frame());
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/true),
            ExternalCaptureWaitAction::kWaitFrameEvent);
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/false),
            ExternalCaptureWaitAction::kSleepRetry);
  EXPECT_FALSE(controller.ShouldSleepAfterFailure());

  // Opening a new shared texture must bypass waiting on an unsignaled
  // frame_event so static screens emit their first frame immediately.
  controller.OnTextureOpened();
  EXPECT_TRUE(controller.needs_initial_frame());
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/true),
            ExternalCaptureWaitAction::kCheckStopOnly);
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/false),
            ExternalCaptureWaitAction::kCheckStopOnly);

  // Initial WAIT_TIMEOUT / pool saturation / readback failure must sleep to
  // rate-limit retries while keeping needs_initial_frame armed.
  EXPECT_TRUE(controller.ShouldSleepAfterFailure());
  EXPECT_TRUE(controller.needs_initial_frame());
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/true),
            ExternalCaptureWaitAction::kCheckStopOnly);

  // Once the first frame is broadcast, normal frame_event waiting resumes.
  controller.OnFrameBroadcast();
  EXPECT_FALSE(controller.needs_initial_frame());
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/true),
            ExternalCaptureWaitAction::kWaitFrameEvent);
  EXPECT_FALSE(controller.ShouldSleepAfterFailure());

  // Reopening a texture re-arms the immediate first-frame grab, and reset
  // clears it cleanly.
  controller.OnTextureOpened();
  EXPECT_TRUE(controller.needs_initial_frame());
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/true),
            ExternalCaptureWaitAction::kCheckStopOnly);
  controller.OnReset();
  EXPECT_FALSE(controller.needs_initial_frame());
  EXPECT_EQ(controller.NextPreAcquireWait(/*has_frame_event=*/true),
            ExternalCaptureWaitAction::kWaitFrameEvent);
}

}  // namespace
}  // namespace imcodes::rd
